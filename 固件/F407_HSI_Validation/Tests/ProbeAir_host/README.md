# R7 probe/Air bridge host checks

Run `powershell -ExecutionPolicy Bypass -File run.ps1` from this folder.
The runner compiles the actual `Core/Src/probe_air_chain.c` with MSVC C11,
warnings treated as errors. The RS485 sample globals and the Air echo result API
are mocked; these tests cannot establish physical UART, probe, or LTE behavior.

Cases cover no fabricated samples, one transmission per sample, latest-only
pending buffering, invalid/expired data rejection, immutable in-flight samples,
actual returned content/CRC/token checking, signed and 32-bit boundaries,
timeout/late-result rejection, and ten independent real-sample snapshots.

Input integers keep the probe units: T and W/H are x10; E is uS/cm.
CRC16/MODBUS runs over the ASCII `S=...` through the final `H` value, excluding
the outer AT marker and `,C=...`. `123456789` has the standard Modbus CRC 4B37.
The Air AT firmware must really echo the payload under ATE1. Its unsupported
marker ERROR is only a terminal marker; CRC/content equality establishes the
local transport result, not Air business handling or Internet delivery.
