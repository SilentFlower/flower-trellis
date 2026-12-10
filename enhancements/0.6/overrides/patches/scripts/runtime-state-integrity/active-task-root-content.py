def _find_repo_root_from_cwd() -> Path | None:
    current = Path.cwd().resolve()
    while True:
        if (current / DIR_WORKFLOW).is_dir():
            return current
        if (current / ".git").exists() or (current / ".git").is_symlink():
            return None
        if current == current.parent:
            return None
        current = current.parent
