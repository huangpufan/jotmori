# 从开发检查到桌面升级

## 选择检查

在仓库根目录使用 Node、npm 和 Rust。首次运行先执行 `npm ci`。`npm run check` 串行执行前端构建（`tsc --noEmit && vite build`）、产物体积门禁（`check:bundle`，JS ≤ 320 KB / 105 KB gz，CSS ≤ 35 KB / 10 KB gz）、漂移与 `INV-07` 解析差异上限门禁（`check:drift`，当前上限 ≤ 8、覆盖 18 份基准 spec）、Vitest（`vitest.config.ts` 限制 `maxForks: 4` 以避免高核机 OOM 与计时抖动）和真实 SQLite 数据层测试（含 `w3_chaos_fuzzer.rs`）。Rust 格式与静态检查可在本机运行 `cargo +1.99.1 fmt --all -- --check` 与 `cargo +1.99.1 clippy -p notes-core --all-targets -- -D warnings`。`npm run typecheck:tests` 对全部测试文件做 TypeScript 类型检查。涉及连续编辑、保存或重开时运行 `npm run benchmark:markdown`，涉及富文档六维交互时运行 `npm run benchmark:feishu`；仓库内公开截图默认受 `UPDATE_PUBLIC_SCREENSHOTS=1` 保护不被常规测试改写。浏览器用例需要 Playwright Chromium，可通过 `JOTMORI_TEST_DRIVER_BIN` 复用预编译 `test_driver`。WSL2 环境下可直接交叉编译并执行 Windows `src-tauri` 单元测试二进制（`cargo xwin test -p jotmori --lib --target x86_64-pc-windows-msvc --no-run --locked`，执行 `.exe` 时须重定向 `< /dev/null`）。完整 CI 同时运行 `benchmark:markdown`、`benchmark:feishu`、模糊与规模测试。[命令清单](../package.json) · [CI](../.github/workflows/windows.yml)

浏览器通过测试桥读写 Rust/SQLite。Windows 快捷键、原生焦点和实体输入法按对应平台步骤验收。破坏性测试使用独立身份和数据目录，安装交付则核对日常桌面的实际程序。[Windows 复验步骤](../docs/windows-acceptance.md#复验步骤)

## 本机桌面升级

每次开发或修复改动完成后，立即交叉编译 Windows 安装包，静默升级当前用户的 Jotmori，保留便签并重启验证。用户于 2026-12-01 明确要求「我说是必须立刻安装啊」。下列步骤针对已有生产安装；首次安装须先核清数据目录是否已有旧便签，原本无数据时记录为空。

**1. 在 WSL 构建并确定本次包的身份。** 从仓库根目录使用生产 Tauri 配置，退出隔离 QA 的构建环境。脚本会检查 cargo-xwin、LLVM、NSIS 和宿主依赖。构建失败就停在该步，旧包即使仍在也不能用于交付。[交叉构建](../scripts/build-windows-cross.sh) · [产物收集](../scripts/collect-installer.mjs)

```bash
set -euo pipefail
unset CARGO_TARGET_DIR
bash scripts/build-windows-cross.sh
version=$(node -p "require('./src-tauri/tauri.conf.json').version")
name="jotmori_${version}_x64-setup.exe"
(cd artifacts && sha256sum -c "$name.sha256")
batch=$(mktemp -d)
cp "artifacts/$name" "$batch/setup.exe"
7z t "$batch/setup.exe" >/dev/null
7z x "-o$batch/payload" "$batch/setup.exe" jotmori.exe >/dev/null
test -s "$batch/payload/jotmori.exe"
(cd "$batch" && sha256sum setup.exe payload/jotmori.exe)
wslpath -w "$batch"
```

保留最后输出的两个 SHA-256 和目录。安装器、包内主程序分别比对；Tauri 可能在打包时写入格式标记。同一版本重编后文件名会相同，已发布版本的哈希仅适用于对应发行物。[历史核验](../docs/verification-history.md)

**构建报错指向旧 QA 目录时。** 若 permissions 文件缺失或构建输出仍引用 `/tmp/jotmori-qa-target`，先查绝对路径来自哪个缓存。确认该 QA 构建已经结束、目录确为可再生缓存，再从仓库根目录执行下列步骤。移动旧缓存使 Cargo 重建，保留原目录供排错。仅发现旧字符串而构建成功时，无须清理。

```bash
rg --no-ignore -l -F '/tmp/jotmori-qa-target' target --glob 'output' --glob '*permissions*' || true
```

若错误来自已停用的 QA 缓存，单独清出该目录。

```bash
if test -d /tmp/jotmori-qa-target; then
  old_qa=$(mktemp -d /tmp/jotmori-stale.XXXXXX)
  mv /tmp/jotmori-qa-target "$old_qa/target"
fi
```

若生产 target 保存了本次报错所引用的旧路径，确认无其他构建使用后，单独隔离生产缓存。

```bash
if test -d target; then
  mkdir -p .tools
  old_build=$(mktemp -d .tools/jotmori-stale.XXXXXX)
  mv target "$old_build/target"
fi
```

随后从步骤 1 开始重新构建。缓存路径和 WSL 标准输入挂起均来自 2026-12-01 的现场记录。从 WSL 调用 Windows PowerShell 时，把脚本交给 `-File` 或命令交给 `-Command`，例如 `powershell.exe -NoProfile -NonInteractive -Command 'Get-Date' < /dev/null`。以下 PowerShell 示例直接在当前用户的 Windows PowerShell 窗口运行。

**2. 准备离线核对工具。** 在上一步的 WSL 会话运行下段，工具留在本批的临时目录。它只读数据库副本，单份检查完整性，两份比较便签、星标、删除状态、历史和原有设置。升级时允许增加设置；几何位置可由宿主在退出时更新。输出只含核对结果。

```bash
cat > "$batch/verify.py" <<'PY'
import hashlib, json, sqlite3, subprocess, sys
from pathlib import Path

def local_path(value):
    if not value.startswith("/"):
        value = subprocess.check_output(["wslpath", "-u", value], text=True).strip()
    return Path(value).resolve(strict=True)

def snapshot(path):
    with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True) as db:
        if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
            raise SystemExit("数据库完整性检查失败")
        fields = {row[1] for row in db.execute("PRAGMA table_info(notes)")}
        star = "starred" if "starred" in fields else "0"
        hashes = []
        for query in ("SELECT id, content, revision, updated_at, deleted_at, "
                      "selection_start, selection_end, " + star + " FROM notes ORDER BY id",
                      "SELECT id, note_id, content, created_at, reason FROM versions ORDER BY id"):
            h = hashlib.sha256()
            for row in db.execute(query):
                h.update(json.dumps(row).encode() + b"\n")
            hashes.append(h.digest())
        settings = dict(db.execute("SELECT key, value FROM settings"))
        return hashes, settings

paths = [local_path(arg) for arg in sys.argv[1:]]
if len(paths) == 1:
    snapshot(paths[0])
    print("数据库副本完整性检查通过")
elif len(paths) == 2 and not paths[0].samefile(paths[1]):
    old, prefs = snapshot(paths[0])
    new, current = snapshot(paths[1])
    if old != new or any(current.get(k) != v for k, v in prefs.items()):
        raise SystemExit("数据有差异，请保留副本核查")
    print("两份独立快照均完整，便签、历史及原有设置一致")
else:
    raise SystemExit("比较需要两份不同的数据库副本")
PY
printf 'WSL 发行版：%s\n批目录（Linux 路径）：%s\n' "$WSL_DISTRO_NAME" "$batch"
```

**3. 校验收音状态、静默升级、重启读回。** 用户于 2026-12-02 明确规则：**「以后只要没有正在收音，都要直接升级」**。先检查 Windows 是否正在使用麦克风/收音（`HKCU:\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone` 下是否存在 `LastUsedTimeStop -eq 0`）。若**未在收音**，直接执行升级：先停止驻留的 `jotmori.exe`（若仍在运行）以获得静止快照，再将 `%LOCALAPPDATA%\app.suishouji.desktop\notes.db*` 复制到临时 `before\` 目录并用 `verify.py` 校验完整性，执行 `setup.exe /S` 静默覆盖安装，核对已安装的 `%LOCALAPPDATA%\Jotmori\jotmori.exe` SHA-256 与包内 `payload\jotmori.exe` 一致，重启 `jotmori.exe`，最后再用 `verify.py` 对比升级前后快照。仅当检测到正在收音或核验失败时才暂停等待。数据副本保存在当前用户的本地目录。

```powershell
& {
    $ErrorActionPreference = 'Stop'
    $distro = Read-Host '步骤 2 的 WSL 发行版'
    $linux = Read-Host '步骤 2 的批目录（Linux 路径）'
    $batch = (wsl.exe -d $distro --exec wslpath -w $linux)
    if ($LASTEXITCODE -ne 0) { throw '无法定位 WSL 批目录' }
    $setupHash = Read-Host '步骤 1 的 setup.exe SHA-256（仅十六进制）'
    $appHash = Read-Host '步骤 1 的 payload/jotmori.exe SHA-256（仅十六进制）'
    $exe = Join-Path $env:LOCALAPPDATA 'Jotmori\jotmori.exe'
    $data = Join-Path $env:LOCALAPPDATA 'app.suishouji.desktop'
    $vault = Join-Path $data 'backups'
    $work = New-Item -ItemType Directory -Path (Join-Path $env:LOCALAPPDATA ("Jotmori-upgrade-" + [guid]::NewGuid()))
    $setup = Join-Path $work.FullName 'setup.exe'
    Copy-Item -LiteralPath (Join-Path $batch.Trim() 'setup.exe') -Destination $setup
    if ((Get-FileHash $setup).Hash -ne $setupHash) { throw '安装包不匹配' }
    if ((Get-FileHash (Join-Path $batch.Trim() 'payload\jotmori.exe')).Hash -ne $appHash) { throw '包内程序不匹配' }
    function Assert-Exited {
        if (Get-Process -Name jotmori -ErrorAction SilentlyContinue) { throw '核对同名进程，等待正常退出' }
    }
    Assert-Exited
    $before = New-Item -ItemType Directory -Path (Join-Path $work.FullName 'before')
    $oldDb = Join-Path $before.FullName 'notes.db'
    if (Test-Path $data) {
        if (!(Test-Path (Join-Path $data 'notes.db'))) { throw '已有数据目录缺少数据库' }
        Get-ChildItem -LiteralPath $data -Filter 'notes.db*' -File | Copy-Item -Destination $before.FullName
        wsl.exe -d $distro --exec python3 "$linux/verify.py" $oldDb
        if ($LASTEXITCODE -ne 0) { throw '升级前副本核验失败' }
    } elseif (Test-Path $exe) { throw '已有安装但找不到数据目录' }

    $existing = @()
    if (Test-Path $vault) { $existing = @(Get-ChildItem $vault -Recurse -File | ForEach-Object FullName) }
    Assert-Exited
    $install = Start-Process -FilePath $setup -ArgumentList '/S' -Wait -PassThru
    if ($install.ExitCode -ne 0) { throw "安装器退出码 $($install.ExitCode)" }
    $file = Get-Item -LiteralPath $exe
    $actual = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
    if ($actual -ne $appHash) { throw '安装目录主程序与包内主程序不符' }
    $file | Select-Object FullName,LastWriteTimeUtc,@{n='Version';e={$_.VersionInfo.FileVersion}} | Out-Host
    Write-Host "已安装主程序 SHA-256 $actual"
    if (!(Get-Process -Name jotmori -ErrorAction SilentlyContinue | Where-Object Path -eq $exe)) {
        Start-Process -FilePath $exe
    }
    $after = Get-Item -LiteralPath (Read-Host '在新窗口确认原便签可读，再从设置热备份；输入返回的数据库完整路径')
    $prefix = $vault + [IO.Path]::DirectorySeparatorChar
    if (!$after.FullName.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or
        $after.FullName -in $existing) { throw '请选择本次在生产数据目录生成的新备份' }
    $running = @(Get-Process -Name jotmori | Where-Object Path -eq $exe)
    if ($running.Count -ne 1) { throw '未找到唯一的目标进程' }
    $running | Select-Object Id,Path,StartTime | Out-Host
    if (Test-Path $oldDb) {
        wsl.exe -d $distro --exec python3 "$linux/verify.py" $oldDb $after.FullName
    } else {
        wsl.exe -d $distro --exec python3 "$linux/verify.py" $after.FullName
    }
    if ($LASTEXITCODE -ne 0) { throw '升级后数据核验失败' }
}
```

核验期间保持便签与设置不变。若等待中断，先核实安装器是否仍在运行、目标程序哈希及进程状态，并沿用此次升级前的副本，再决定从哪一步继续。遇到差异，保留前后副本核查。`notes.db.v1.bak` 保存迁移前的状态，直接覆盖正在使用的数据库会丢弃之后的新编辑。[恢复边界](../docs/architecture.md#快照与恢复)
