#ifndef STATION_H
#define STATION_H
#include <stdint.h>

/* A1: main loop only. Board services are replaceable in host tests. */
void Station_Init(void);
void Station_Poll(void);
uint32_t Board_Now(void);
uint32_t Board_Boot(void);
const char *Board_Mount(void);    /* NULL on success */
void Board_Print(const char *line);
int Board_Char(void);             /* -1 none, -2 corrupted command */
void Board_Line(unsigned row, const char *text, int alert);
#endif
