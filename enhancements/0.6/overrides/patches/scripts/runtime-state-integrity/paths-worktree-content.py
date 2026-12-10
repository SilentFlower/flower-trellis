def get_repo_root(start_path: Path | None = None) -> Path:
    """Find the nearest directory containing .trellis/ folder without crossing Git boundaries.

    This stops at `.git` (file, directory, or symlink) so nested worktrees such as
    `.claude/worktrees/<name>` without a local `.trellis/` never bleed into the parent repo.

    Args:
        start_path: Starting directory to search from. Defaults to current directory.

    Returns:
        Path to repository root, the enclosing Git boundary, or current directory if not found.
    """
    start = (start_path or Path.cwd()).resolve()
    current = start.parent if start.is_file() else start

    while True:
        if (current / DIR_WORKFLOW).is_dir():
            return current
        if (current / ".git").exists() or (current / ".git").is_symlink():
            return current
        if current == current.parent:
            break
        current = current.parent

    # Fallback to current directory if no .trellis/ found
    return Path.cwd().resolve()


# =============================================================================
# Developer
# =============================================================================

def _read_developer_file(dev_file: Path) -> str | None:
    """Read developer name from a regular `.trellis/.developer` file."""
    if dev_file.is_symlink() or not dev_file.is_file():
        return None

    try:
        content = dev_file.read_text(encoding="utf-8")
        for line in content.splitlines():
            if line.startswith("name="):
                name = line.split("=", 1)[1].strip()
                if name:
                    return name
    except (OSError, IOError):
        pass

    return None


def _linked_worktree_main_root(repo_root: Path) -> Path | None:
    """Resolve the main worktree root for a standard linked Git worktree (read-only)."""
    dot_git = repo_root / ".git"
    if dot_git.is_symlink() or not dot_git.is_file():
        return None
    try:
        lines = dot_git.read_text(encoding="utf-8").splitlines()
    except (OSError, IOError, UnicodeDecodeError):
        return None
    if not lines or not lines[0].strip().startswith("gitdir:"):
        return None
    gitdir_raw = lines[0].split(":", 1)[1].strip()
    if not gitdir_raw:
        return None
    gitdir_candidate = Path(gitdir_raw)
    gitdir = gitdir_candidate.resolve() if gitdir_candidate.is_absolute() else (repo_root / gitdir_candidate).resolve()

    commondir_file = gitdir / "commondir"
    if commondir_file.is_symlink() or not commondir_file.is_file():
        return None
    try:
        commondir_raw = commondir_file.read_text(encoding="utf-8").strip()
    except (OSError, IOError, UnicodeDecodeError):
        return None
    if not commondir_raw:
        return None
    common_candidate = Path(commondir_raw)
    common_dir = common_candidate.resolve() if common_candidate.is_absolute() else (gitdir / common_candidate).resolve()
    if common_dir.name != ".git" or not common_dir.is_dir():
        return None
    main_root = common_dir.parent
    if main_root == repo_root.resolve():
        return None
    return main_root


def get_developer(repo_root: Path | None = None) -> str | None:
    """Get developer name from `.developer`, falling back read-only to main worktree.

    Args:
        repo_root: Repository root path. Defaults to auto-detected.

    Returns:
        Developer name or None if not initialized.
    """
    if repo_root is None:
        repo_root = get_repo_root()

    local_name = _read_developer_file(repo_root / DIR_WORKFLOW / FILE_DEVELOPER)
    if local_name is not None:
        return local_name

    main_root = _linked_worktree_main_root(repo_root)
    if main_root is not None:
        return _read_developer_file(main_root / DIR_WORKFLOW / FILE_DEVELOPER)

    return None
