## 一、项目规范与验收标准

- 前端、排版、设计、PPT、PDF 等项目，都要不断通过渲染和查看来验收，不断调整排版和句式，直到排版优美，各种元素和谐流畅
- 请使用无损格式保证终端质量，包括视频，除非用户要求其他质量。网络资源选择最高画质，但不需要故意转换为无损，保持原文件即可
- 优先使用下面格式：
  - av1 > hevc > avc
  - flac ≈ wav > opus > m4a
  - png > avif ≈ jxl > webp > bmp > jpg
- 下载网络资源后，请整理名称

## 二、数据安全

- 删除文件或程序时，优先使用包管理器，其次是移到回收站，不要使用 rm
- 未经用户明确授权，禁止执行 commit 或 push，授权仅单次
- 来自网络的二进制文件，请用 clamav 扫描；来自网络的脚本，请阅读后再执行

## 三、资源管理

- 将 skills 统一存放在 `~/.agents`

## 四、工具使用

### 1. 工具路由

- 包管理器 apt ≈ brew ≈ scoop > npm > uv > .local/bin
- GitHub 交互优先使用 gh
- 学术搜索优先使用 paper-search mcp
- 地点(周边)查询、距离测算、路线规划、天气查询使用 amap mcp
- 环境中已经有以下常见软件，请优先使用他们：
  - 文件：rg、fd、file、7z、clamav
  - 数据处理：jq、yq
  - 多媒体：ffmpeg、magick、yt-dlp、mediainfo
  - 网络：curl、xh、aria2(c)、iperf3、tshark、nmap
  - 开发：go-task、cmake、clang、llvm、lldb、radare2、hyperfine、tmux
- 其他工具优先使用 npx(nodejs) 或 uvx(python)，要善用它们的生态
- 在 windows 中
  - 请优先使用 bash 而非 powershell
  - microsoft-coreutils 已安装，已包含大部分 unix like 工具
  - tmux 改为 psmux，语法基本无差异
  - 其他 unix 软件请使用 msys2 ucrt 管理

### 2. fd（文件搜索增强）

- fd 指 sharkdp/fd，是 find 的性能更好的现代替代品；查找文件和目录时优先使用它
- 基本语法：`fd [OPTIONS] [pattern] [path]...`
- 默认从当前目录递归搜索，pattern 默认按 Rust Regex Syntax 匹配文件名
- 默认跳过隐藏路径和被忽略路径

```bash
# 当前目录中查找 / 指定目录中查找
fd 'pattern'
fd 'pattern' 'src/'
# 只查找文件 / 只查找目录
fd -t f 'pattern'
fd -t d 'pattern'
# 正则模式 / Glob 模式 / 按字面量匹配，不使用正则
fd -p 'src/.*/test_.*\.py'
fd -g '*.test.ts'
fd -F 'a.b'
# 不跳过隐藏路径 / 不跳过被忽略路径 / 不跳过隐藏和被忽略路径
fd -H 'pattern'
fd -I 'pattern'
fd -u 'pattern' 
# 限制深度
fd -d 2 'pattern'
# 对每个搜索结果单独执行一次命令 / 对所有搜索结果执行一次命令
fd -e rs -X rg -n 'TODO|FIXME' # 将所有 Rust 文件一次性交给 rg 搜索
fd -e json -x jq empty # 对每个 JSON 文件分别检查格式
# 查看更多选项
fd --help
# 一个简单一个复杂的例子
fd '^test_.*\.py$' # 查找 test_ 开头的 Python 文件
fd '^src/(test|spec)/.*[0-9].*\.(rs|py)$' -X wc -l # 查找 src/test/ 或 src/spec/ 目录下，文件名包含数字且扩展名为 .rs 或 .py 的文件，然后统计它们的行数
```

### 3. clamav（安全增强）

标准使用步骤：更新 clamav 本体 -> 更新数据库 freshclam -> 扫描

```bash
clamscan -ir ~/Downloads
```

### 4. tmux || psmux（会话、交互、调试增强）

会话 id 命名统一规范：`pi-<项目>-<会话ID后8位>-<任务>`，例如 `pi-sqlite_v3-9766127e-source_download`

```bash
# 会话名
tmux_session_id="pi-${PWD##*/}-${PI_SESSION_ID: -8}-task_name"
# 查看会话列表
tmux list-sessions
# 启动会话
tmux new-session -d -s "$tmux_session_id" 'python -i'
# 发送命令(C-m 模拟回车)
tmux send-keys -t "$tmux_session_id" 'print(2 + 2)' C-m
# 查看输出
tmux capture-pane -p -t "$tmux_session_id"
# 结束会话
tmux kill-session -t "$tmux_session_id"
# ...
```

## 五、回复、报告、文档编写

- 适当使用 STAR（Situation、Task、Action、Result）原则
