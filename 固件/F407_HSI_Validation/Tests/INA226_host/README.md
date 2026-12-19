# INA226 host tests

Run `powershell -NoProfile -ExecutionPolicy Bypass -File .\run.ps1` from this directory, or pass the script's full path. Requires the installed Visual Studio 2022 C compiler referenced in `build_host.cmd`.

The test executable compiles the actual `Core/Src/ina226_test.c` and actual `Core/Inc/ina226_test.h`, `i2c.h`, and `usart1_test.h`. A force-included host HAL header defines the `main.h` include guard to avoid compiling MCU registers on Windows. The production source is neither copied nor edited. Every scenario runs in a fresh process to reset static state.

The mock checks the I2C2 handle, shifted address 0x80, 8-bit register address, two-byte MSB-first payload, and bounded 15 ms timeout on every transaction. It records all transfers and captures serial messages. It independently supplies identification, raw measurements, conversion-ready and overflow flags, and I2C failures. Diagnostic and recovery API stubs provide configurable register snapshots, release/end line levels, pulse counts, duration and all five recovery outcomes. Recovery clears the mock HAL error, as DeInit/reinit do, so preserving the original INA failure evidence is checked independently of the current HAL state. A transfer is rejected by the harness whenever recovery has left I2C initialization invalid.

All original 19 scenarios remain: 200 ms startup delay; accepted die revision 0x2261 with manufacturer 0x5449; exact configuration/readback/trigger order (0x4520, CAL=3413, MASK=0, 0x4523); CVRF wait and timeout; 12 V/75 mA/0.9 W fixture; negative current; overflow invalidation; disconnect and exact 2 s retry/recovery; calibration reset; bad IDs and config readback; failure of each sample register read; initial I2C init recovery; tick counter wraparound. Initial init failure now exercises the intended delayed behavior: recovery first, no ID traffic until 2 s later, then re-identification and sampling.

Six additional scenarios verify original WRONG_START evidence and FAIL/DIAG/RECOVER ordering despite HAL error clearing; retry timing measured from recovery completion; no register traffic after SCL-low, SDA-low, init-failed or idle-failed recovery results; exactly bounded retry attempts and eventual re-identification/sample after recovery succeeds; and the recovery retry delay across tick wraparound. Release and final GPIO levels are checked separately from original FAIL-line levels. There are 25 independent-process scenarios in total.

This suite compiles the real INA226 driver but stubs the recovery API. It does not execute the GPIO pulse/reset implementation in `Core/Src/i2c.c`; that implementation is tested separately in `Tests/I2C2_host`.

`last_run.txt` contains the source SHA256, compiler output, and case results. All host build artifacts remain under this directory. These files are not added to Keil. Passing these tests does not establish hardware I2C connectivity, electrical compatibility, measurement accuracy, or on-board operation.
