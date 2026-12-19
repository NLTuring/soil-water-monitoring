# RS485 soil-probe driver host validation

`run.ps1` compiles the production `Core/Src/rs485_probe_test.c` together with a
small fake HAL, using MSVC C11 with `/W4 /WX`. Each scenario runs in a fresh
process, so the production driver's static state is initialized independently.
No production file is copied, altered, or replaced by a second implementation.

Run from PowerShell:

```powershell
& 'C:\Users\17922\Documents\STUDY\STM32\STM32_F407_VET6_Project\F407_HSI_Validation\Tests\RS485_host\run.ps1'
```

The 31 scenarios exercise:

- Three-second startup delay, the exact read-only request and direction pin
  ordering. UART transmission is modeled as completing the final stop bit
  before the blocking HAL function returns.
- The manual's response `01 03 08 02 92 FF 9B 03 E8 00 38 57 B6`, including its
  CRC and the values 65.8%, -10.1 C, 1000 uS/cm and pH 5.6.
- Signed temperature parsing, including -0.1 C, the signed 16-bit minimum, and
  zero measurements. The minimum-value case checks arithmetic only; it is not
  a claim about the probe's physical temperature range.
- Wrong CRC, address, function, byte count, missing/extra bytes, and Modbus
  exception replies. Failed frames never publish a new valid measurement.
- The twelve-millisecond frame gap; a `Poll` timestamp one tick behind an IRQ;
  replies arriving after the 500 ms deadline; idle traffic and local TX echo;
  an immediate first byte at the transition from transmit to receive.
- UART transmit errors/timeouts, RX errors, HAL's receive-complete/error callback
  ordering, RX re-arm failures, queue overflow and oversize frames. DE returns
  low after every attempted transmission. A failed RX re-arm is retried on the
  next scheduled request.
- Last good data remaining visible with `valid=0` after a failed next attempt,
  startup tick wrap, UART initialization failure, and unrelated UART callbacks.

`last_run.txt` records the production source path, its SHA256, the run time,
compiler output and scenario results. The fake HAL never opens a COM port.
These checks verify software behavior only. Connector wiring, isolated power,
physical RS485 waveforms and an actual probe response require the board test.
