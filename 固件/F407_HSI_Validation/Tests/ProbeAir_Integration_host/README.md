# Three-module integration scenarios

Run `run.ps1` on the configured Windows machine. MSVC builds the actual
`rs485_probe_test.c`, `air780_at_test.c`, and `probe_air_chain.c` together.
No probe sample globals or Air result API are fabricated by this test driver.
Modbus frames enter USART2 RX callbacks; emulated modem responses enter UART4 RX
callbacks. The main loop polls the three sources in production order.

The ten independent scenarios cover a continuous valid chain; probe absent;
bad Modbus CRC; modem absent; payload corruption; echo without terminal; terminal
without echo; modem restart; numeric CME terminal; and textual CME terminal.
An immediate modem echo arrives before the TX-complete callback. Successful
scenarios require at least ten actual parsed, returned frames. Every negative
scenario requires zero CHAIN PASS messages.

This is software integration validation with simulated wire endpoints, not an
actual MCU, sensor, Air module, power-supply or radio test. Output and source
hashes are in `last_run.txt`.
