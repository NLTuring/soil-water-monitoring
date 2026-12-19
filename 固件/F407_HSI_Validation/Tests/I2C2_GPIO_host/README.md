# I2C2 GPIO read-only ID diagnostic host tests

This harness compiles the real `Core/Src/i2c2_gpio_diag.c` against a small HAL/CMSIS stub. It does not duplicate the driver or replace it with a test implementation. Run `powershell -ExecutionPolicy Bypass -File .\run.ps1` from this directory. The build uses the installed Visual Studio 2022 Community C compiler with `/std:c11 /W4 /WX`; each scenario runs in its own process. `last_run.txt` records the actual source path, SHA-256, timestamp, build output and results.

## Protocol and timing model

The slave model responds to physical open-drain SCL/SDA edges. It decodes the exact address-write byte `0x80`, the permitted register pointer `0xFE` or `0xFF`, a repeated START and address-read byte `0x81`. It drives data and ACK on clock falling edges, samples transmitted bits on rising edges, and checks the master's ACK after the first byte and NACK after the last byte. Successful reads must finish with a physical STOP, both pins released, GPIO open-drain with no internal pull-up, and `g_i2c2_init_status == HAL_ERROR` so hardware I2C cannot accidentally be reused without explicit initialization.

The DWT stub advances CYCCNT and model time from `__NOP()`. Normal half periods are 100 microseconds; SCL-high polling uses 10 microsecond steps with a 5 millisecond bound. The harness rejects millisecond HAL delays during an active transaction and checks nominal SCL high/low times and a maximum SCL period of 1 millisecond. The current normal read takes 10.71 milliseconds in the model, with a maximum rising-edge interval of 300 microseconds at the repeated-START boundary. A 300 microsecond clock stretch raises the maximum interval to 500 microseconds. Timing under intentionally stuck-line faults is checked against the bounded failure behavior rather than the normal clock-period requirement.

## Coverage

The recorded run passes 26 scenarios:

- Manufacturer ID `0x5449`, die IDs `0x2260` and `0x2261`, and all-zero data, including byte order and master ACK/NACK.
- Address-write, register-pointer and address-read NACK, preserving the ACK progress mask.
- Initially low SCL or SDA, plus an MCU-driven SDA that is released by deinitializing the hardware peripheral.
- Finite clock stretching and permanent SCL-low faults during address transmission and data reception.
- SDA held low while transmitting a one, at repeated START, at STOP, or during the final released-bus hold.
- Invalid register, null output and null diagnostic arguments, with no GPIO/peripheral side effects.
- Initially stopped DWT, DWT stopping during a transaction, invalid HCLK, and CYCCNT wraparound.

Failure checks retain the output sentinel, freeze the first failure's stage, bit, ACK mask and physical line levels before cleanup, and require both master output latches released afterward. Timer failure returns status `6` (`I2C2_GPIO_TIMER_FAILED`) without relying on the failed timer to generate a cleanup STOP. All waits and the timer's own progress check are bounded.

## Limits

A successful transport result does not validate INA226 identity: the all-zero scenario deliberately returns transport success, and the caller must compare the manufacturer ID and masked die ID. The API reads only identification registers and does not validate conversion, configuration, calibration, current or power measurements.

This is a digital protocol and fault model. It does not establish actual pin timing, pull-up resistance, rise time, capacitance, voltage levels, board connectivity, isolation/buffer behavior or interrupt-induced timing on hardware. Those require the physical board and suitable measurements.
