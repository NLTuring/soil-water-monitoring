# Air780EG R7 host verification

Run `run.ps1` from PowerShell. The installed MSVC compiler builds the actual
`Core/Src/air780_at_test.c`, force-including a HAL replacement. Each scenario
starts in a fresh process. This checks command serialization, response parsing,
fault handling, limited retries and clock rollover; it does not prove hardware,
RF registration, Internet connectivity or server receipt.

The UART callback order and error rearming tests model STM32 HAL's behavior:
an RX completion with pending FE/ORE must not erase ErrorCode before the HAL
error callback runs. The TX completion watchdog verifies an absent completion
cannot prevent every later retry. CPIN errors are evaluated separately from
the UART/identity verification, including the expected CME 10 without a card.

R7 adds a single-mailbox payload transport API. Tests require the complete
actual UART4 echoed line to match the accepted outbound frame, followed by an
ERROR or syntactically valid nonempty CME terminal, then ATE0/OK restoration.
These expected unknown-command rejections are transport terminators, not
successful Air application processing. No source-only copy or standalone OK
can count as a payload result. Faults, wrong/old/missing data, late replies,
restoration errors, TX ownership, RDY restart, input length/control-byte guards,
and retained result ownership are covered. UART and modem replies are simulated;
actual hardware remains to be exercised.
