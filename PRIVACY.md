# Privacy

KernelStudio has **no telemetry, analytics, crash reporting or accounts**.
It does not phone home. The project operates no server that receives data
from it.

## What stays where

| Data | Where it lives |
|---|---|
| Your files | The notebook environment's disk (`/kaggle/working`, `/content`, the Jupyter server). KernelStudio reads and writes them only when you act in the IDE |
| Settings | `<data dir>/settings.json` in your workspace (`.kernelstudio/`) |
| Run options of a file | In the settings file, as plain text. Left out of workspace exports |
| Experiment runs | `<data dir>/experiments.db` (SQLite) in your workspace |
| Terminal scrollback | Memory of the runtime process only (2 MiB per terminal). Never written to disk, gone when the session ends |
| Agent credentials | Wherever each agent keeps them (for example `~/.claude`, `~/.codex`). KernelStudio never reads them |

Traffic between the IDE in your browser and the kernel uses the notebook's
own connection, as every notebook output does. On hosted platforms that
connection passes through the platform, under its privacy policy.

## When KernelStudio contacts the network

Only when you ask for something that needs the network:

| Action | Contacts |
|---|---|
| Model or dataset search, info, download, preview | Hugging Face Hub (`huggingface.co`, `datasets-server.huggingface.co`) or Kaggle, through their official Python libraries or API, with your token if you configured one |
| Installing an agent | npm or the agent vendor's installer, exactly as shown in the confirmation dialog |
| Git clone, fetch, pull, push | The remote you named |
| `python -m kernelstudio doctor --network` | `pypi.org:443` (a TCP connection test, no data sent) |

Coding agents you launch contact their own vendors (Anthropic, OpenAI,
Google, …) under their own terms. Their prompts can include your files.
That is how the agents work, and it is between you and the agent vendor.

The editor's Markdown preview does not load remote images.

## Exports

`studio.export()` writes an archive to a path you choose. It never uploads
it. Credentials are excluded by default (SECURITY.md). Review the file list
before sharing an archive: pattern matching cannot find every secret in
source code.

## Platform data

Kaggle and Colab have their own policies on notebook content, logs and
outputs. KernelStudio does not change what those platforms collect.
