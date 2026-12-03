# Third-party credits

## Direct JavaScript dependencies

This covers `dependencies` and `devDependencies` in `package.json`. Versions are pinned in `pnpm-lock.yaml`.

| Packages | License |
| --- | --- |
| `@modelcontextprotocol/sdk` | [MIT](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/LICENSE) |
| `better-sqlite3` | [MIT](https://github.com/WiseLibs/better-sqlite3/blob/master/LICENSE); bundled SQLite is [public domain](https://www.sqlite.org/copyright.html) |
| `next`, `eslint-config-next` | [MIT](https://github.com/vercel/next.js/blob/canary/license.md) |
| `react`, `react-dom` | [MIT](https://github.com/facebook/react/blob/main/LICENSE) |
| `zod` | [MIT](https://github.com/colinhacks/zod/blob/main/LICENSE) |
| `qrcode-generator` | [MIT](https://github.com/kazuhikoarase/qrcode-generator/blob/master/LICENSE); QR code of the checkout link on the 402 card |
| `@types/better-sqlite3`, `@types/node`, `@types/react`, `@types/react-dom` | [MIT](https://github.com/DefinitelyTyped/DefinitelyTyped/blob/master/LICENSE) |
| `eslint` | [MIT](https://github.com/eslint/eslint/blob/main/LICENSE) |
| `tsx` | [MIT package metadata](https://www.npmjs.com/package/tsx/v/4.23.15) for the locked version |
| `typescript` | [Apache-2.0](https://github.com/microsoft/TypeScript/blob/main/LICENSE.txt) |
| `vite` | [MIT](https://github.com/vitejs/vite/blob/main/LICENSE) |
| `vitest` | [MIT](https://github.com/vitest-dev/vitest/blob/main/LICENSE) |

Runtime/build tools: [Node.js](https://github.com/nodejs/node/blob/main/LICENSE) (MIT and bundled notices) and [pnpm](https://github.com/pnpm/pnpm/blob/main/LICENSE) (MIT). Other packages explicitly allowed to run install scripts: [esbuild](https://github.com/evanw/esbuild/blob/main/LICENSE.md) (MIT), [sharp](https://github.com/lovell/sharp/blob/main/LICENSE) (Apache-2.0), and [unrs-resolver](https://www.npmjs.com/package/unrs-resolver) (MIT package metadata).

## Firmware and circuit tools

| Tool | Use and license |
| --- | --- |
| `pio`: PlatformIO Core and Espressif 32 platform | Builds the ESP32 target and optional hardware harness. [Core license](https://github.com/platformio/platformio-core/blob/develop/LICENSE), [platform license](https://github.com/platformio/platform-espressif32/blob/develop/LICENSE) (Apache-2.0); [Arduino-ESP32](https://github.com/espressif/arduino-esp32/blob/master/LICENSE.md) (LGPL-2.1, with bundled notices). |
| GNU `g++` | Compiles executables for host-side I²C tests, which the gate then runs. [GCC copying terms](https://gcc.gnu.org/onlinedocs/gcc/Copying.html) (GPL-3.0-or-later; runtime exception where applicable). |
| `ato` and its solver | Public atopile CLI and solver check the draft circuit (`src/lib/kit/gates.ts`, `solver_gate.py`). [MIT](https://github.com/atopile/atopile/blob/main/LICENSE); solver script runs under [Python](https://docs.python.org/3/license.html) (PSF terms). |
| Espressif QEMU and `esptool` | Separate ESP32 emulation prototype; not required for the host-model kit gate. `esptool` prepares flash images in the prototype and optional hardware harness. [Espressif QEMU](https://github.com/espressif/qemu/blob/esp-develop/COPYING) (GPL-2.0 with per-file terms), [esptool](https://github.com/espressif/esptool/blob/master/LICENSE) (GPL-2.0-or-later). |
| `sh` and Claude Code | The driver adapter starts an operator-configured generator via the system shell (`src/lib/driver/generate.ts`). The shell license depends on the system implementation; the default CLI uses [Claude Code terms](https://code.claude.com/docs/en/legal-and-compliance). |

- [Poppler](https://poppler.freedesktop.org) `pdftoppm` (GPL-2.0, used as a tool): renders datasheet pages to images for the page reader (`src/lib/reader/pages.ts`)
- [NumPy](https://numpy.org/doc/stable/license.html) (BSD-3-Clause), [CuPy](https://github.com/cupy/cupy/blob/main/LICENSE) (MIT), [NVIDIA CUDA](https://docs.nvidia.com/cuda/eula/) (NVIDIA terms), and [ngspice](https://ngspice.sourceforge.io/licence.html) (BSD and compatible component licenses): offline I²C RC simulation and cross-check (`scripts/busmc/`). Not required to serve an Order key check.

## Services and reference material

- [Verda Inference](https://verda.com/inference): OpenAI-compatible open-model API (EU). Runs the driver code generation on the hosted app (DeepSeek V4.1 Flash 1017) and the generator comparison in `docs/verda.md` (`scripts/verda/`).
- [vLLM](https://github.com/vllm-project/vllm/blob/main/LICENSE) (Apache-2.0), [PyTorch](https://github.com/pytorch/pytorch/blob/main/LICENSE) (BSD-3-Clause), and [uv](https://github.com/astral-sh/uv) (MIT/Apache-2.0): standalone GPU reader server and environment (`scripts/gpu/`).
- [Zig](https://ziglang.org) (MIT, via the `ziglang` PyPI wheel): `zig c++` as the host C++ compiler where g++ is missing (`scripts/verda/`).
- **Keenable** — Search, typed Fetch, Time Machine page history, and Monitors. [Terms](https://keenable.ai/terms). The app uses retrieved sources to make its own kit, not to redistribute fetched pages, snippets, or search results.
- **CREEM** — test-mode customers, checkout, credit accounts, debit/reversal transactions and signed webhook events. [Terms](https://www.creem.io/terms) · [API docs](https://docs.creem.io/).
- **Boat** — VM hosting for the event deployment. [Service and terms information](https://boat.dev/).
- **GitHub Actions** — pre-fab CI example and composite action use [checkout](https://github.com/actions/checkout), [setup-node](https://github.com/actions/setup-node) and [upload-artifact](https://github.com/actions/upload-artifact).
- **Verda Inference** — alternate driver-generation backend evaluated during the event, not the default local generator. [Service terms](https://verda.com/terms-of-service).
- **Manufacturer datasheets** — manufacturer-specific terms apply; see each kit’s source URL. Wiring references include [Espressif’s Arduino I²C documentation](https://docs.espressif.com/projects/arduino-esp32/en/latest/api/i2c.html) and [NXP UM10204](https://www.nxp.com/docs/en/user-guide/UM10204.pdf).

## Models

- **Anthropic Claude Opus 5.5** (`claude-opus-5-5`) drives the constrained Workstation demo through Claude Code and FirstAck MCP (`scripts/agent-live.ts`). It does not generate kits in that demo.

- **Anthropic Claude Sonnet 5.5** (`claude-sonnet-5-5`) generates and repairs driver code by default. **Claude Fable 5.2** and **Sonnet 5.5** supplied comparison answers in the datasheet experiments; Claude Code agents also assisted development. [Anthropic commercial terms](https://www.anthropic.com/legal/commercial-terms) · [Claude Code terms](https://code.claude.com/docs/en/legal-and-compliance).
- **OpenAI GPT-6.2 Sol** assisted development and the dependency audit; not called by the app. [OpenAI terms](https://openai.com/policies/terms-of-use/).
- **DeepSeek V4.1 Flash 1017**, **GLM 5.4**, and **Kimi K3.1 Pro** generated driver code in the alternate-generator evaluation under [Verda Inference terms](https://verda.com/terms-of-service). The service terms apply to the hosted calls; the model weights are not part of this repository.
- **Qwen3-VL-4B-Instruct** (Qwen) and [cyankiwi's AWQ-4bit checkpoint](https://huggingface.co/cyankiwi/Qwen3-VL-4B-Instruct-AWQ-4bit) (Apache-2.0): standalone GPU reader; weights not included.
- **Kimi K3.1 Pro** and **GLM 5.4** on Verda Inference also read application-circuit figures as page images when `FIGURE_READER=on` (`src/lib/kit/figure.ts`, `docs/niche-results.md`).

## Video recorder (`scripts/record/`, not part of the app)

- [Playwright Core](https://github.com/microsoft/playwright) (Apache-2.0) driving an installed Google Chrome / Chromium
- [FFmpeg](https://ffmpeg.org) (LGPL/GPL, used as a tool) with [x264](https://www.videolan.org/developers/x264.html) (GPL-2.0, used as a tool): encodes the recorded frames

## Workstation page (public/workstation)

- [three.js](https://threejs.org) r170 (MIT), vendored as `public/workstation/vendor/three.min.js` (CommonJS build wrapped as a classic script). Licence: `public/workstation/vendor/THREE-LICENSE.txt`.

## Pitch deck (docs/deck)

- [Archivo Narrow](https://fonts.google.com/specimen/Archivo+Narrow) (SIL OFL 1.1) and [JetBrains Mono](https://fonts.google.com/specimen/JetBrains+Mono) (SIL OFL 1.1), loaded from Google Fonts; the deck falls back to system fonts offline. Visual style from Arda's art direction v3 (`docs/brand/art-direction.md` on `hack/arctic/arda-brand`).
- `docs/deck/vendor/` contains the offline [three.js](https://threejs.org) r170 classic build ([MIT license](docs/deck/vendor/THREE-LICENSE.txt)) and `packages.js`, Arda's procedural package models from the Workstation.
