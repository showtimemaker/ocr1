#!/usr/bin/env python3

import os
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path


PYTHON_VERSION = "3.15.2"
PYTHON_BUILD = "20261201"
ROOT = Path(__file__).resolve().parents[1]
VENV = ROOT / ".venv"
PYTHON_SOURCE = ROOT / "src" / "python"
REQUIREMENTS = PYTHON_SOURCE / "requirements.txt"
PROJECT_DIST = ROOT / "dist"
BUILD_DIST = ROOT / "build" / "python-dist"
WORK = ROOT / "build" / "pyinstaller"


def standalone_target() -> str:
    system = platform.system().lower()
    machine = platform.machine().lower()
    if machine in {"amd64", "x86_64"}:
        arch = "x86_64"
    elif machine in {"arm64", "aarch64"}:
        arch = "aarch64"
    elif machine in {"i386", "i686"}:
        arch = "i686"
    else:
        raise RuntimeError(f"Unsupported machine: {machine}")

    if system == "darwin":
        target = f"{arch}-apple-darwin"
    elif system == "linux":
        target = f"{arch}-unknown-linux-gnu"
    elif system == "windows":
        target = f"{arch}-pc-windows-msvc"
    else:
        raise RuntimeError(f"Unsupported platform: {system}")

    return target


def asset_name() -> str:
    target = standalone_target()
    return f"cpython-{PYTHON_VERSION}+{PYTHON_BUILD}-{target}-install_only.tar.gz"


def download_asset(destination: Path) -> None:
    name = asset_name()
    url = (
        "https://github.com/astral-sh/python-build-standalone/releases/download/"
        f"{PYTHON_BUILD}/{name}"
    )
    print(f"Downloading python-build-standalone: {url}")
    urllib.request.urlretrieve(url, destination)


def find_python(root: Path) -> Path:
    candidates = [
        root / "bin" / "python3",
        root / "bin" / "python",
        root / "python.exe",
        root / "Scripts" / "python.exe",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    raise RuntimeError(f"No Python executable found in extracted runtime: {root}")


def prepare_venv() -> Path:
    marker = VENV / ".python-build-standalone.json"
    if marker.is_file():
        python = find_python(VENV)
        result = subprocess.run(
            [str(python), "--version"],
            cwd=ROOT,
            check=True,
            capture_output=True,
            text=True,
        )
        if PYTHON_VERSION in f"{result.stdout}{result.stderr}":
            return python

    if VENV.exists():
        shutil.rmtree(VENV)

    VENV.mkdir(parents=True)
    with tempfile.TemporaryDirectory(prefix="ocr1-python-") as temp_dir:
        temp = Path(temp_dir)
        archive = temp / asset_name()
        download_asset(archive)

        extract_dir = temp / "extract"
        extract_dir.mkdir()
        with tarfile.open(archive, "r:gz") as tar:
            tar.extractall(extract_dir)

        extracted_python = extract_dir / "python"
        if not extracted_python.is_dir():
            matches = [
                path
                for path in extract_dir.rglob("python")
                if path.is_dir() and find_python_quiet(path)
            ]
            if not matches:
                raise RuntimeError("The downloaded archive did not contain a Python runtime.")
            extracted_python = matches[0]

        shutil.copytree(extracted_python, VENV, dirs_exist_ok=True)

    python = find_python(VENV)
    marker.write_text(
        (
            "{\n"
            f'  "pythonVersion": "{PYTHON_VERSION}",\n'
            f'  "build": "{PYTHON_BUILD}",\n'
            f'  "asset": "{asset_name()}"\n'
            "}\n"
        ),
        encoding="utf-8",
    )
    subprocess.run([str(python), "--version"], cwd=ROOT, check=True)
    return python


def find_python_quiet(root: Path) -> bool:
    try:
        find_python(root)
        return True
    except RuntimeError:
        return False


def run(python: Path, args: list[str]) -> None:
    subprocess.run([str(python), *args], cwd=ROOT, check=True)


def main() -> None:
    if not REQUIREMENTS.is_file():
        raise RuntimeError(f"Missing requirements file: {REQUIREMENTS}")

    python = prepare_venv()
    run(python, ["-m", "pip", "install", "--disable-pip-version-check", "--upgrade", "pip"])
    run(
        python,
        [
            "-m",
            "pip",
            "install",
            "--disable-pip-version-check",
            "--no-input",
            "--upgrade",
            "-r",
            str(REQUIREMENTS),
            "pyinstaller",
        ],
    )

    legacy_dist = PYTHON_SOURCE / "dist"
    if legacy_dist.exists():
        shutil.rmtree(legacy_dist)
    if BUILD_DIST.exists():
        shutil.rmtree(BUILD_DIST)
    if WORK.exists():
        shutil.rmtree(WORK)
    BUILD_DIST.mkdir(parents=True)
    WORK.mkdir(parents=True)

    binary_name = "ocr1-python.exe" if os.name == "nt" else "ocr1-python"
    run(
        python,
        [
            "-m",
            "PyInstaller",
            "--noconfirm",
            "--clean",
            "--onefile",
            "--name",
            "ocr1-python",
            "--distpath",
            str(BUILD_DIST),
            "--workpath",
            str(WORK),
            "--specpath",
            str(WORK),
            "--collect-all",
            "mlx_vlm",
            "--collect-all",
            "transformers",
            "--collect-all",
            "mlx",
            "--collect-all",
            "mlx_lm",
            "--collect-all",
            "huggingface_hub",
            "--collect-all",
            "tokenizers",
            "--collect-all",
            "safetensors",
            "--collect-all",
            "fitz",
            str(PYTHON_SOURCE / "main.py"),
        ],
    )

    binary = BUILD_DIST / binary_name
    if not binary.is_file():
        raise RuntimeError(f"PyInstaller did not create {binary}")
    if os.name != "nt":
        binary.chmod(0o755)

    PROJECT_DIST.mkdir(parents=True, exist_ok=True)
    project_binary = PROJECT_DIST / binary_name
    shutil.copy2(binary, project_binary)
    if os.name != "nt":
        project_binary.chmod(0o755)

    print(f"Built standalone OCR binary: {binary}")
    print(f"Copied standalone OCR binary to: {project_binary}")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"error: {error}", file=sys.stderr)
        raise
