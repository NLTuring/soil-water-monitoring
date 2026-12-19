/* Standalone ARMCC5 image: no debugger-host semihosting calls. */
#if defined(__CC_ARM)
#pragma import(__use_no_semihosting)
void _sys_exit(int return_code)
{
  (void)return_code;
  while (1) {}
}
void _ttywrch(int character) { (void)character; }
#endif
