# R3 static open-drain and USART1 host tests

Run `powershell -ExecutionPolicy Bypass -File .\run.ps1` from this directory. The harness compiles and links the actual production `Core/Src/i2c2_static_diag.c` and `Core/Src/usart1_test.c` together, with a small HAL/register stub. It does not duplicate either module. Visual Studio 2022 Community builds the sources as C11 with `/W4 /WX`; each scenario runs in a fresh process. `last_run.txt` records both production-source SHA-256 hashes, the timestamp, compiler output and results.

The GPIO model derives physical SCL/SDA from the real output latch, open-drain configuration, simulated failed low drivers and external low holds. It records actual edges, including any SDA edge while SCL is high, and checks that unrelated GPIOB pins remain unchanged. This verifies the ordinary 16 state transitions; the exceptional command-0 release under a failed SCL driver is intentionally allowed to release SDA even when SCL cannot be pulled low.

UART input enters through the buffer passed by the real module to `HAL_UART_Receive_IT`, followed by the real `HAL_UART_RxCpltCallback`. Only a subsequent real `USART1_Test_Poll` may execute commands. TX completion uses the real HAL callback, checks in-flight bytes were not overwritten and captures the transmitted byte stream. No private production ring-buffer variables are exposed to the harness.

The runner exercises **34 scenarios for each of two builds** (`APP_AIR_MODE=7` and `8`). The test links UART4 spies for only the selected owner and checks RX, TX and error dispatch. USART2 uses separate RS485 spies.

- Default release, open-drain mode, no internal pull-up and released ODR preload.
- All 16 source/target state combinations, each with a duplicate-command check requiring no extra pin writes or edges.
- All four states held through 40 seconds of polling, with periodic reporting, no timeout or pin rewrites and measurement flags disabled.
- SCL low-drive failure blocking SDA changes, and command 0 still releasing both lines after that fault.
- SDA low-drive failure, externally held-low SCL/SDA and a GPIO-configuration mismatch, all reported without a false local match.
- Tick wraparound during a held state.
- Actual RX-interrupt/main-loop separation, including CR/LF and ordinary-character consumption.
- A genuinely full 1023-byte production TX ring: ordinary text followed by command 0 is consumed and releases the pins even when its confirmation log is rejected; no ordinary RX bytes remain stranded afterward.
- Setting the command handler to NULL restores exact raw echo and no longer changes the static state.
- The existing 128-byte-per-poll RX work limit.
- Shared USART2 RX/error callback routing reaches RS485 spies without touching USART1 counters or its receive state. The actual RS485 parser is tested separately in `Tests/RS485_host`.

These are software, register and digital edge-model tests. They do not validate real pin voltages, buffer offsets, board continuity or UART wiring. The release-command test assumes the byte was successfully received and queued; it does not promise delivery after RX overflow, a disconnected serial link or reset. Long held-low states are deliberate electrical test states, not normal I2C transactions or sensor identity checks.
