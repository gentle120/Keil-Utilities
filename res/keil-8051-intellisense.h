#pragma once

/* Editor approximations for the Cx51 and C251 language extensions. */
#define bit unsigned char
#define sbit volatile unsigned char
#define sfr volatile unsigned char
#define sfr16 volatile unsigned short
#define sfr32 volatile unsigned long

/* Memory spaces and models have no equivalent in the editor's C dialect. */
#define bdata
#define code
#define data
#define far
#define huge
#define idata
#define near
#define pdata
#define xdata
#define compact
#define large
#define small

/* Bare numeric suffixes such as "interrupt 1" rely on parser recovery. */
#define _at_
#define _priority_
#define _task_
#define interrupt
#define reentrant
#define using
