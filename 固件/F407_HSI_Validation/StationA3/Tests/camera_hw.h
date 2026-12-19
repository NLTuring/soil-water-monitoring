/* Host-only register and DMA boundary. Test payload exercises the J2
 * marker parser but is NOT a decodable photograph. */
static uint8_t regs[65536];
static unsigned fake_shots, fake_quality, fake_errors;
static int fake_mode, dma_busy, sensor_running, reset_high;
enum { OK_FRAME, NO_SENSOR, BAD_SIZE, NO_EOI, ONE_LARGE, ALL_LARGE, NO_DONE, BAD_SLEEP };
static void reset_pin(int release) { reset_high=release; sensor_running=0; }
static void bus_init(void) { reset_pin(0); dma_busy=0; }
static void sccb_reset(void) { }
static int sccb(uint16_t reg, uint8_t *v, int read)
{
    if (fake_mode==NO_SENSOR || !reset_high) return 0;
    if (read) {
        if (reg==0x300a) *v=0x56;
        else if (reg==0x300b) *v=0x40;
        else *v=regs[reg];
        if (reg==0x3008 && fake_mode==BAD_SLEEP && *v==0x42) *v=0x02;
    } else {
        regs[reg]=*v;
        if (reg==0x3008) sensor_running=*v==2;
    }
    return 1;
}
static int dma_idle(void) { return !dma_busy; }
static int dma_start(void)
{
    if (dma_busy || !sensor_running) { ++fake_errors; return 0; }
    dma_busy=1;
    ++fake_shots;
    fake_quality=regs[0x4407];
    return 1;
}
static int dma_stop(void) { dma_busy=0; return 1; }
static int dma_poll(int timeout, uint32_t *bytes)
{
    static const uint8_t head[]={
        0,0xff,0xd8,0xff,0xe0,0,4,0xff,0xd9, /* EOI inside header is not terminal */
        0xff,0xc0,0,17,8,3,0xc0,5,0,3,1,0x21,0,2,0x11,1,3,0x11,1,
        0xff,0xda,0,12,3,1,0,2,0x11,3,0x11,0,63,0
    };
    if (fake_mode==NO_DONE && !timeout) return 0;
    dma_busy=0;
    if (timeout) return -1;
    if ((fake_mode==ONE_LARGE && fake_quality==6) || fake_mode==ALL_LARGE) return -2;
#ifdef A3_MEDIA_LAB
    /* The peer fixture supplies a decodable image at the simulated DMA edge. */
    if (peer_frame(bytes)) return 1;
#endif
    memset(RAW,17,FRAME_BYTES);
    memcpy(RAW,head,sizeof(head));
    if (fake_mode==BAD_SIZE) RAW[17]=1;
    RAW[500]=255; RAW[501]=0;
    RAW[59000]=255; RAW[59001]=fake_mode==NO_EOI?0:0xd9;
    *bytes=59004;
    return 1;
}
