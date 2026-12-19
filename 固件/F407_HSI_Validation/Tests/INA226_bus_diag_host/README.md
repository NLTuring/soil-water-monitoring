# INA226 R2 high-level diagnostic host tests

Run `run.ps1` from PowerShell. The runner compiles the actual
`Core/Src/ina226_bus_diag.c` using MSVC C11 with `/W4 /WX`, then starts a fresh
process for each scenario. `last_run.txt` records the production source SHA256.

Only this test directory is modified. Nothing is added to the Keil target.
The HAL, GPIO ID-reader and recovery APIs are mocks; this does not test the
physical bus, GPIO waveform implementation or the real USART interrupt driver.

Coverage:

- Startup waits 200 ms; actual hardware/GPIO register fields are logged.
- A single shifted-address 0x80 hardware probe uses one trial and timeout 15.
- Probe failure status, error, CR1/SR1 and line levels survive recovery resetting
  the simulated peripheral. Probe logs precede recovery.
- Hardware probe success skips recovery; hardware-init or recovery failure does
  not prevent the later GPIO identity attempts.
- FE and FF are separate polls with 50 ms spacing; PASS requires both successful
  transfer statuses and matching identity, allowing die-revision low bits.
- The next round begins 2 seconds after completion, including mocked transfer
  durations. Startup and retry are checked across unsigned tick wrap.
- A new round clears the old DID until the current FF attempt finishes.
- Normal measurement ready/valid remain zero and no normal HAL memory read or
  write is allowed. Hardware probe and recovery never repeat across rounds.

All tests execute the production state machine, with no private-state hooks.
