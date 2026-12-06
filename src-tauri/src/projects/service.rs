//! 项目管理的核心逻辑：读写配置、校验、增删改、扫描结果拼装。
//!
//! 所有函数都接收配置文件路径（不依赖 `AppHandle`），方便在测试里直接用临时目录。
//!
//! 并发与阻塞：
//! - 读改写由一个进程级互斥锁串行化，锁内只做「读配置 → 改内存 → 保存」，不做目录扫描；
//! - 扫描（可能很慢：网络目录、海量目录）在锁外进行，因此扫描期间其他项目操作不会被阻塞；
//! - 跨进程写入由应用的单实例机制保证（不在本模块处理）。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::thread;

use super::config::{self, StoredFolder, StoredProject};
use super::paths;
use super::scan;
use super::types::{FolderNode, ProjectNode};
use crate::error::{AppError, AppResult};

/// 项目名最大字符数
pub const MAX_NAME_CHARS: usize = 64;

/// 并行扫描文件夹的最大线程数（控制并发 I/O，避免占满系统线程或磁盘队列）
const MAX_SCAN_THREADS: usize = 8;

static LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn lock() -> MutexGuard<'static, ()> {
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 串行执行一次「读 → 改 → 写」。闭包里不要做扫描等耗时操作。
fn with_lock<T>(f: impl FnOnce() -> AppResult<T>) -> AppResult<T> {
    let _guard = lock();
    f()
}

/* ───────── 读取 ───────── */

/// 读取配置并并行扫描每个文件夹中的仓库（扫描在锁外，保持原有项目与文件夹顺序）
pub fn list(config_path: &Path) -> AppResult<Vec<ProjectNode>> {
    let config = with_lock(|| config::load(config_path))?;
    let flat_folders: Vec<&StoredFolder> = config
        .projects
        .iter()
        .flat_map(|project| project.folders.iter())
        .collect();
    let mut scanned = scan_folders_parallel(&flat_folders).into_iter();
    let projects = config
        .projects
        .into_iter()
        .map(|project| {
            let count = project.folders.len();
            let folders = scanned.by_ref().take(count).collect();
            ProjectNode { id: project.id, name: project.name, folders }
        })
        .collect();
    Ok(projects)
}

/* ───────── 项目 ───────── */

pub fn create(config_path: &Path, name: &str) -> AppResult<ProjectNode> {
    let project = with_lock(|| {
        let name = validate_name(name)?;
        let mut config = config::load(config_path)?;
        let project = StoredProject { id: new_id(), name, folders: Vec::new() };
        config.projects.push(project.clone());
        config::save(config_path, &config)?;
        Ok(project)
    })?;
    Ok(ProjectNode { id: project.id, name: project.name, folders: Vec::new() })
}

/// 重命名项目（只更新配置，不重新扫描文件夹，返回的 `folders` 为空）
pub fn rename(config_path: &Path, project_id: &str, name: &str) -> AppResult<ProjectNode> {
    let (id, name) = with_lock(|| {
        let name = validate_name(name)?;
        let mut config = config::load(config_path)?;
        let project = config
            .projects
            .iter_mut()
            .find(|project| project.id == project_id)
            .ok_or_else(|| AppError::NotFound("项目不存在".into()))?;
        project.name = name;
        let result = (project.id.clone(), project.name.clone());
        config::save(config_path, &config)?;
        Ok(result)
    })?;
    Ok(ProjectNode { id, name, folders: Vec::new() })
}

pub fn delete(config_path: &Path, project_id: &str) -> AppResult<()> {
    with_lock(|| {
        let mut config = config::load(config_path)?;
        let before = config.projects.len();
        config.projects.retain(|project| project.id != project_id);
        if config.projects.len() == before {
            return Err(AppError::NotFound("项目不存在".into()));
        }
        config::save(config_path, &config)
    })
}

/* ───────── 文件夹 ───────── */

/// 给项目添加文件夹并立即扫描（保存与扫描分别在锁内 / 锁外）
pub fn add_folder(config_path: &Path, project_id: &str, path: &str) -> AppResult<FolderNode> {
    let folder = with_lock(|| {
        let mut config = config::load(config_path)?;
        let project = config
            .projects
            .iter_mut()
            .find(|project| project.id == project_id)
            .ok_or_else(|| AppError::NotFound("项目不存在".into()))?;

        let canonical = canonical_dir(path)?;
        let duplicate = project
            .folders
            .iter()
            .any(|folder| same_path(&folder.path, &canonical));
        if duplicate {
            return Err(AppError::invalid("该文件夹已在项目中"));
        }

        let folder = StoredFolder { id: new_id(), path: paths::path_string(&canonical) };
        project.folders.push(folder.clone());
        config::save(config_path, &config)?;
        Ok(folder)
    })?;
    Ok(build_folder(&folder))
}

pub fn remove_folder(config_path: &Path, project_id: &str, folder_id: &str) -> AppResult<()> {
    with_lock(|| {
        let mut config = config::load(config_path)?;
        let project = config
            .projects
            .iter_mut()
            .find(|project| project.id == project_id)
            .ok_or_else(|| AppError::NotFound("项目不存在".into()))?;

        let before = project.folders.len();
        project.folders.retain(|folder| folder.id != folder_id);
        if project.folders.len() == before {
            return Err(AppError::NotFound("文件夹不存在".into()));
        }
        config::save(config_path, &config)
    })
}

/// 重新扫描指定项目下的单个文件夹（锁内查找配置，锁外扫描磁盘）
pub fn rescan_folder(config_path: &Path, project_id: &str, folder_id: &str) -> AppResult<FolderNode> {
    let folder = with_lock(|| {
        let config = config::load(config_path)?;
        let project = config
            .projects
            .iter()
            .find(|project| project.id == project_id)
            .ok_or_else(|| AppError::NotFound("项目不存在".into()))?;
        project
            .folders
            .iter()
            .find(|folder| folder.id == folder_id)
            .cloned()
            .ok_or_else(|| AppError::NotFound("文件夹不存在".into()))
    })?;
    Ok(build_folder(&folder))
}

/* ───────── 内部辅助 ───────── */

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn validate_name(raw: &str) -> AppResult<String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(AppError::invalid("项目名称不能为空"));
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(AppError::invalid(format!("项目名称不能超过 {MAX_NAME_CHARS} 个字符")));
    }
    Ok(name.to_string())
}

/// 校验并规范化用户选择（或手输）的目录。
///
/// 只做「空值校验」与「路径解析」两件事：**不 trim 路径**，
/// 目录名以空格结尾是合法路径，trim 会指向另一个（可能存在的）目录。
fn canonical_dir(path: &str) -> AppResult<PathBuf> {
    if path.is_empty() {
        return Err(AppError::invalid("请选择一个文件夹"));
    }
    let canonical = fs::canonicalize(path)
        .map_err(|_| AppError::invalid(format!("文件夹不存在或无法访问：{path}")))?;
    if !canonical.is_dir() {
        return Err(AppError::invalid(format!("不是文件夹：{path}")));
    }
    Ok(canonical)
}

/// 比较两个路径是否指向同一目录：优先规范化（文件夹可能已被删除，退化为字符串比较）
fn same_path(stored: &str, candidate: &Path) -> bool {
    let stored_path = Path::new(stored);
    match (fs::canonicalize(stored_path), fs::canonicalize(candidate)) {
        (Ok(a), Ok(b)) => a == b,
        _ => stored_path == candidate,
    }
}

/// 并发扫描多个文件夹，结果严格保持与输入切片一致的顺序。
fn scan_folders_parallel(folders: &[&StoredFolder]) -> Vec<FolderNode> {
    if folders.is_empty() {
        return Vec::new();
    }
    if folders.len() == 1 {
        return vec![build_folder(folders[0])];
    }

    let max_workers = thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(4)
        .min(MAX_SCAN_THREADS);
    let worker_count = folders.len().min(max_workers);
    if worker_count <= 1 {
        return folders.iter().map(|folder| build_folder(folder)).collect();
    }

    let next_index = AtomicUsize::new(0);
    let mut ordered: Vec<Option<FolderNode>> = vec![None; folders.len()];
    let run_worker = || {
        let mut local = Vec::new();
        loop {
            let idx = next_index.fetch_add(1, Ordering::Relaxed);
            if idx >= folders.len() {
                break;
            }
            local.push((idx, build_folder(folders[idx])));
        }
        local
    };

    thread::scope(|scope| {
        let handles: Vec<_> = (1..worker_count).map(|_| scope.spawn(run_worker)).collect();

        for (idx, node) in run_worker() {
            ordered[idx] = Some(node);
        }

        for handle in handles {
            for (idx, node) in handle.join().expect("folder scan worker panicked") {
                ordered[idx] = Some(node);
            }
        }
    });

    ordered
        .into_iter()
        .map(|slot| slot.expect("every folder must be scanned"))
        .collect()
}

/// 扫描单个文件夹（锁外调用）
fn build_folder(folder: &StoredFolder) -> FolderNode {
    let path = PathBuf::from(&folder.path);
    let name = folder_name(&path);
    match scan::scan_folder(&path) {
        Some(outcome) => FolderNode {
            id: folder.id.clone(),
            path: folder.path.clone(),
            name,
            exists: true,
            is_repo: outcome.is_repo,
            repos: outcome.repos,
            truncated: outcome.truncated,
        },
        None => FolderNode {
            id: folder.id.clone(),
            path: folder.path.clone(),
            name,
            exists: false,
            is_repo: false,
            repos: Vec::new(),
            truncated: false,
        },
    }
}

fn folder_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| paths::path_string(path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::scan::init_repo;

    struct Fixture {
        dir: tempfile::TempDir,
    }

    impl Fixture {
        fn new() -> Self {
            Self { dir: tempfile::tempdir().expect("temp dir") }
        }

        fn config(&self) -> PathBuf {
            self.dir.path().join("config").join("projects.json")
        }

        /// 在临时目录里建一个普通文件夹（返回规范化后的路径，macOS 上 /var 会变成 /private/var）
        fn folder(&self, name: &str) -> PathBuf {
            // Windows 创建末尾带空格的目录时需要扩展路径。
            let path = fs::canonicalize(self.dir.path()).unwrap().join(name);
            fs::create_dir_all(&path).expect("create folder");
            fs::canonicalize(path).expect("canonicalize folder")
        }

        fn repo(&self, name: &str) -> PathBuf {
            let path = self.dir.path().join(name);
            init_repo(&path);
            fs::canonicalize(path).expect("canonicalize repo")
        }
    }

    fn repo_paths(folder: &FolderNode) -> Vec<String> {
        folder.repos.iter().map(|repo| repo.name.clone()).collect()
    }

    #[test]
    fn create_list_rename_delete() {
        let f = Fixture::new();
        let path = f.config();

        let created = create(&path, "  AgentFlow  ").unwrap();
        assert_eq!(created.name, "AgentFlow", "名称应去掉首尾空格");
        assert!(created.folders.is_empty());
        assert!(uuid::Uuid::parse_str(&created.id).is_ok(), "ID 应为 uuid v4");

        assert_eq!(list(&path).unwrap(), vec![created.clone()]);

        let renamed = rename(&path, &created.id, "AgentFlow 2").unwrap();
        assert_eq!(renamed.name, "AgentFlow 2");
        assert_eq!(list(&path).unwrap()[0].name, "AgentFlow 2");

        delete(&path, &created.id).unwrap();
        assert!(list(&path).unwrap().is_empty());
    }

    #[test]
    fn list_on_missing_config_is_empty() {
        let f = Fixture::new();
        assert!(list(&f.config()).unwrap().is_empty());
    }

    #[test]
    fn validates_project_name() {
        let f = Fixture::new();
        let path = f.config();

        assert!(matches!(create(&path, "   "), Err(AppError::Invalid(_))));
        assert!(matches!(create(&path, ""), Err(AppError::Invalid(_))));

        let long = "名".repeat(MAX_NAME_CHARS + 1);
        let err = create(&path, &long).unwrap_err();
        assert!(matches!(err, AppError::Invalid(_)));
        assert!(err.to_string().contains("64"));

        let exact = "名".repeat(MAX_NAME_CHARS);
        assert_eq!(create(&path, &exact).unwrap().name, exact);
    }

    #[test]
    fn missing_ids_return_not_found() {
        let f = Fixture::new();
        let path = f.config();
        let project = create(&path, "P").unwrap();
        let folder_dir = f.folder("work");

        assert!(matches!(rename(&path, "nope", "X"), Err(AppError::NotFound(_))));
        assert!(matches!(delete(&path, "nope"), Err(AppError::NotFound(_))));
        assert!(matches!(
            add_folder(&path, "nope", folder_dir.to_str().unwrap()),
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            remove_folder(&path, &project.id, "nope"),
            Err(AppError::NotFound(_))
        ));
    }

    #[test]
    fn add_folder_scans_nested_repos() {
        let f = Fixture::new();
        let path = f.config();
        let project = create(&path, "P").unwrap();

        let root = f.folder("root");
        init_repo(&root.join("web"));
        init_repo(&root.join("services/auth"));
        fs::create_dir_all(root.join("node_modules/skipped")).unwrap();

        let folder = add_folder(&path, &project.id, root.to_str().unwrap()).unwrap();
        assert!(folder.exists);
        assert!(!folder.is_repo);
        assert!(!folder.truncated);
        assert_eq!(folder.name, "root");
        assert_eq!(repo_paths(&folder), vec!["services/auth", "web"]);
        assert_eq!(folder.repos[0].path, paths::path_string(&root.join("services").join("auth")));

        // 扫描结果不入库，list 重新扫描后一致
        let listed = list(&path).unwrap();
        assert_eq!(listed[0].folders.len(), 1);
        assert_eq!(repo_paths(&listed[0].folders[0]), vec!["services/auth", "web"]);
    }

    #[test]
    fn add_folder_that_is_itself_a_repo() {
        let f = Fixture::new();
        let path = f.config();
        let project = create(&path, "P").unwrap();
        let repo = f.repo("solo");

        let folder = add_folder(&path, &project.id, repo.to_str().unwrap()).unwrap();
        assert!(folder.is_repo);
        assert_eq!(folder.name, "solo");
        assert_eq!(repo_paths(&folder), vec!["solo"]);
        assert_eq!(folder.repos[0].path, paths::path_string(&repo));
    }

    #[test]
    fn rejects_duplicate_missing_and_file_paths() {
        let f = Fixture::new();
        let path = f.config();
        let project = create(&path, "P").unwrap();
        let dir = f.folder("dup");

        add_folder(&path, &project.id, dir.to_str().unwrap()).unwrap();
        let err = add_folder(&path, &project.id, dir.to_str().unwrap()).unwrap_err();
        assert!(matches!(err, AppError::Invalid(_)));
        assert!(err.to_string().contains("已在项目中"));

        // 同一路径的不同写法也算重复
        let trailing = format!("{}/", dir.to_str().unwrap());
        assert!(matches!(add_folder(&path, &project.id, &trailing), Err(AppError::Invalid(_))));

        let missing = f.dir.path().join("nope");
        assert!(matches!(
            add_folder(&path, &project.id, missing.to_str().unwrap()),
            Err(AppError::Invalid(_))
        ));

        let file = f.dir.path().join("file.txt");
        fs::write(&file, "x").unwrap();
        let err = add_folder(&path, &project.id, file.to_str().unwrap()).unwrap_err();
        assert!(err.to_string().contains("不是文件夹"), "{err}");

        // 失败不应写入配置
        assert_eq!(list(&path).unwrap()[0].folders.len(), 1);
    }

    #[test]
    fn keeps_paths_with_trailing_spaces() {
        let f = Fixture::new();
        let path = f.config();
        let project = create(&path, "P").unwrap();

        // 目录名以空格结尾：不能被 trim 成另一个目录
        let with_space = f.folder("repo ");
        let without_space = f.folder("repo");
        // Git for Windows 无法直接在末尾带空格的路径下 init，先建库再移入。
        let nested = f.repo("nested");
        fs::rename(nested, with_space.join("only-in-spaced")).unwrap();

        let folder = add_folder(&path, &project.id, with_space.to_str().unwrap()).unwrap();
        assert_eq!(folder.name, "repo ", "文件夹名保留结尾空格");
        assert_eq!(repo_paths(&folder), vec!["only-in-spaced"]);
        assert_eq!(Path::new(&folder.path), with_space.as_path());

        // 另一个（不含空格的）目录仍可单独添加
        add_folder(&path, &project.id, without_space.to_str().unwrap()).unwrap();
        assert_eq!(list(&path).unwrap()[0].folders.len(), 2);

        // 空值校验与路径解析分开：空字符串报错，而不是去找 trim 后的目录
        assert!(matches!(add_folder(&path, &project.id, ""), Err(AppError::Invalid(_))));
    }

    #[test]
    fn remove_folder_keeps_other_folders() {
        let f = Fixture::new();
        let path = f.config();
        let project = create(&path, "P").unwrap();
        let a = f.folder("a");
        let b = f.folder("b");
        let first = add_folder(&path, &project.id, a.to_str().unwrap()).unwrap();
        add_folder(&path, &project.id, b.to_str().unwrap()).unwrap();

        remove_folder(&path, &project.id, &first.id).unwrap();
        let listed = list(&path).unwrap();
        assert_eq!(listed[0].folders.len(), 1);
        assert_eq!(listed[0].folders[0].name, "b");
    }

    #[test]
    fn deleted_folder_stays_but_is_marked_missing() {
        let f = Fixture::new();
        let path = f.config();
        let project = create(&path, "P").unwrap();
        let dir = f.folder("gone");
        init_repo(&dir.join("repo"));
        add_folder(&path, &project.id, dir.to_str().unwrap()).unwrap();

        fs::remove_dir_all(&dir).unwrap();
        let listed = list(&path).unwrap();
        let folder = &listed[0].folders[0];
        assert!(!folder.exists);
        assert!(folder.repos.is_empty());
        assert!(!folder.is_repo);
        assert!(!folder.truncated);
    }

    #[test]
    #[cfg(unix)]
    fn folder_replaced_by_symlink_is_unavailable() {
        let f = Fixture::new();
        let path = f.config();
        let project = create(&path, "P").unwrap();

        let original = f.dir.path().join("work");
        init_repo(&original.join("repo"));
        add_folder(&path, &project.id, original.to_str().unwrap()).unwrap();

        // 原目录被移走，同名的链接指向别处的仓库
        let elsewhere = f.repo("elsewhere");
        fs::remove_dir_all(&original).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &original).unwrap();

        let listed = list(&path).unwrap();
        let folder = &listed[0].folders[0];
        assert!(!folder.exists, "被替换成符号链接的目录必须标记为不可用");
        assert!(folder.repos.is_empty());
    }

    #[test]
    fn corrupt_config_is_reported_and_not_overwritten() {
        let f = Fixture::new();
        let path = f.config();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let broken = "{ \"version\": 1, \"projects\": [";
        fs::write(&path, broken).unwrap();

        assert!(matches!(list(&path), Err(AppError::Config(_))));
        assert!(matches!(create(&path, "P"), Err(AppError::Config(_))));
        assert_eq!(fs::read_to_string(&path).unwrap(), broken);
    }

    #[test]
    fn keeps_project_order_and_versions() {
        let f = Fixture::new();
        let path = f.config();
        create(&path, "A").unwrap();
        create(&path, "B").unwrap();
        let names: Vec<_> = list(&path).unwrap().into_iter().map(|project| project.name).collect();
        assert_eq!(names, vec!["A", "B"]);

        let raw: serde_json::Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(raw["version"], 1);
    }

    #[test]
    fn list_scans_many_folders_in_parallel_preserving_order() {
        let f = Fixture::new();
        let path = f.config();

        let pa = create(&path, "Alpha").unwrap();
        let pb = create(&path, "Beta-Empty").unwrap();
        let pc = create(&path, "Gamma").unwrap();

        let mut expected_a = Vec::new();
        for index in 0..6 {
            let name = format!("a-dir-{index:02}");
            let dir = if index == 2 {
                f.repo(&name)
            } else {
                let dir = f.folder(&name);
                if index != 4 {
                    init_repo(&dir.join(format!("repo-{index}")));
                }
                dir
            };
            let added = add_folder(&path, &pa.id, dir.to_str().unwrap()).unwrap();
            expected_a.push((added.id, name, dir));
        }
        // 删除其中一个文件夹，验证并发扫描下缺失目录也能按原顺序返回
        fs::remove_dir_all(&expected_a[5].2).unwrap();

        let mut expected_c = Vec::new();
        for index in 0..6 {
            let name = format!("c-dir-{index:02}");
            let dir = f.folder(&name);
            init_repo(&dir.join(format!("svc-{index}")));
            let added = add_folder(&path, &pc.id, dir.to_str().unwrap()).unwrap();
            expected_c.push((added.id, name));
        }

        let listed = list(&path).unwrap();
        assert_eq!(listed.len(), 3);
        assert_eq!(listed[0].id, pa.id);
        assert_eq!(listed[1].id, pb.id);
        assert_eq!(listed[2].id, pc.id);

        assert_eq!(listed[0].folders.len(), 6);
        assert!(listed[1].folders.is_empty());
        assert_eq!(listed[2].folders.len(), 6);

        for (index, (id, name, _)) in expected_a.iter().enumerate() {
            let folder = &listed[0].folders[index];
            assert_eq!(&folder.id, id);
            assert_eq!(&folder.name, name);
            match index {
                2 => {
                    assert!(folder.exists);
                    assert!(folder.is_repo);
                    assert_eq!(repo_paths(folder), vec![name.clone()]);
                }
                4 => {
                    assert!(folder.exists);
                    assert!(!folder.is_repo);
                    assert!(folder.repos.is_empty());
                }
                5 => {
                    assert!(!folder.exists);
                    assert!(!folder.is_repo);
                    assert!(folder.repos.is_empty());
                }
                _ => {
                    assert!(folder.exists);
                    assert!(!folder.is_repo);
                    assert_eq!(repo_paths(folder), vec![format!("repo-{index}")]);
                }
            }
        }

        for (index, (id, name)) in expected_c.iter().enumerate() {
            let folder = &listed[2].folders[index];
            assert_eq!(&folder.id, id);
            assert_eq!(&folder.name, name);
            assert!(folder.exists);
            assert_eq!(repo_paths(folder), vec![format!("svc-{index}")]);
        }
    }

    #[test]
    fn rename_does_not_scan_folders_and_preserves_them_in_config() {
        let f = Fixture::new();
        let path = f.config();
        let project = create(&path, "OldName").unwrap();
        let dir = f.folder("workspace");
        init_repo(&dir.join("app"));
        let folder = add_folder(&path, &project.id, dir.to_str().unwrap()).unwrap();

        let renamed = rename(&path, &project.id, "  NewName  ").unwrap();
        assert_eq!(renamed.id, project.id);
        assert_eq!(renamed.name, "NewName");
        assert!(renamed.folders.is_empty(), "重命名不应扫描并返回文件夹");

        let listed = list(&path).unwrap();
        assert_eq!(listed[0].name, "NewName");
        assert_eq!(listed[0].folders.len(), 1);
        assert_eq!(listed[0].folders[0].id, folder.id);
        assert_eq!(repo_paths(&listed[0].folders[0]), vec!["app"]);
    }

    #[test]
    fn rescan_folder_updates_single_folder_and_validates_ids() {
        let f = Fixture::new();
        let path = f.config();
        let project = create(&path, "P").unwrap();
        let dir = f.folder("work");
        init_repo(&dir.join("alpha"));

        let added = add_folder(&path, &project.id, dir.to_str().unwrap()).unwrap();
        assert_eq!(repo_paths(&added), vec!["alpha"]);

        // 目录中新增仓库后，单目录重扫应立即发现
        init_repo(&dir.join("beta"));
        let rescanned = rescan_folder(&path, &project.id, &added.id).unwrap();
        assert_eq!(rescanned.id, added.id);
        assert_eq!(rescanned.name, "work");
        assert!(rescanned.exists);
        assert_eq!(repo_paths(&rescanned), vec!["alpha", "beta"]);

        // 目录被删除后，单目录重扫返回 exists=false
        fs::remove_dir_all(&dir).unwrap();
        let missing = rescan_folder(&path, &project.id, &added.id).unwrap();
        assert!(!missing.exists);
        assert!(missing.repos.is_empty());

        // 不存在的项目 / 文件夹返回 NotFound
        assert!(matches!(rescan_folder(&path, "nope", &added.id), Err(AppError::NotFound(_))));
        assert!(matches!(rescan_folder(&path, &project.id, "nope"), Err(AppError::NotFound(_))));
    }
}
