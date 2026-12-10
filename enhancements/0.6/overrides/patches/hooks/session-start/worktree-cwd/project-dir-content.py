    def _nearest_git_root(start: Path) -> Path | None:
        current = start.parent if start.is_file() else start
        while True:
            if (current / ".git").exists() or (current / ".git").is_symlink():
                return current
            if current == current.parent:
                return None
            current = current.parent

    # Try platform-specific env vars, but follow hook cwd when switched to another Git worktree
    project_dir_env_vars = [
        "CLAUDE_PROJECT_DIR",
        "QODER_PROJECT_DIR",
        "CODEBUDDY_PROJECT_DIR",
        "FACTORY_PROJECT_DIR",
        "CURSOR_PROJECT_DIR",
        "GEMINI_PROJECT_DIR",
        "KIRO_PROJECT_DIR",
        "COPILOT_PROJECT_DIR",
        "TRAE_PROJECT_DIR",
        "ZCODE_PROJECT_DIR",
    ]
    env_project_dir = None
    for var in project_dir_env_vars:
        val = os.environ.get(var)
        if val:
            env_project_dir = Path(_normalize_windows_shell_path(val)).resolve()
            break
    raw_cwd = hook_input.get("cwd")
    cwd_path = (
        Path(_normalize_windows_shell_path(raw_cwd)).resolve()
        if isinstance(raw_cwd, str) and raw_cwd
        else None
    )
    cwd_git_root = _nearest_git_root(cwd_path) if cwd_path is not None else None
    if cwd_git_root is not None and (
        env_project_dir is None or _nearest_git_root(env_project_dir) != cwd_git_root
    ):
        project_dir = cwd_git_root
    elif env_project_dir is not None:
        project_dir = env_project_dir
    else:
        project_dir = cwd_path or Path(".").resolve()
    if cwd_git_root is not None and not (project_dir / ".trellis").is_dir():
        sys.exit(0)
