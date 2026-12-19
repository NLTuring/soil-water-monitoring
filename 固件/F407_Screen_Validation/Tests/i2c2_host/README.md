# I2C2 bus recovery host verification

Run `run.ps1` on this Windows machine. `build_host.cmd` selects the installed
Visual Studio 2022 Community C compiler, then compiles the **actual**
`Core/Src/i2c.c` together with the host model using `/W4 /WX`.
The source is not copied or reimplemented inside the test harness.
Each scenario executes in a separate process. `last_run.txt` records the source
SHA256, build output, timestamp and every scenario result.

The GPIO model combines the master's open-drain output, external low drivers,
external pull-ups and bounded slave clock stretching. It checks GPIO mode/pull
settings, released ODR preload before output mode, STOP preparation and edge,
clock release before sampling, reset/reinitialization ordering, and cleanup on
failed recovery. No SR2 field exists in the host peripheral structure, so an
accidental diagnostic SR2 access fails compilation.

Scenarios include idle and MCU-held SDA, slave release on pulse 1/5/9, permanent
SDA or SCL low, finite and excessive clock stretch, SCL/SDA stuck during STOP,
initialization failure, either line low after restoring alternate function,
millisecond-counter wrap, read-only diagnostic snapshots and repeated recovery.
Persistent faults must return a distinct failure result, remain released in
open-drain GPIO mode, and never attempt more than nine bus-clear clock pulses.
The extra SCL edge needed for STOP is checked separately from bus-clear pulses.

These are software tests, not hardware validation. The model does not reproduce
STM32 silicon errata, analog filtering, electrical thresholds or the PCA9517
buffer's internal analog behavior. Successful host results do not establish
that the physical shared INA226/FT6336/AP3216C bus has recovered or that sensor samples are valid.

Copied into the isolated screen-validation project on 2026-11-29. Recovery source and i2c.h are byte-identical to the previously used F407_HSI_Validation files. The only HAL-stub adaptation is recognition of SCREEN_MAIN_H, the new project header guard. The test compiles the new project actual Core/Src/i2c.c; no old firmware is modified.
