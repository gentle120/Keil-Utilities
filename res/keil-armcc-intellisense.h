#pragma once

/* Editor spellings for ARMCC's built-in tokens used by the runtime headers. */

/* ARMCC's C library headers mark declarations with __declspec(__nothrow) and
 * __declspec(__noreturn).  cpptools' EDG front end does not accept __declspec
 * in clang mode, and misparses the declaration as a K&R parameter list, which
 * then swallows the rest of the translation unit.  The attributes carry no
 * meaning for IntelliSense, so erase them. */
#ifndef __declspec
#define __declspec(attribute)
#endif

/* rt_misc.h returns small structs in registers with __value_in_regs. */
#ifndef __value_in_regs
#define __value_in_regs
#endif
#ifndef __INT64
#define __INT64 long long
#endif

#ifndef __int64
#define __int64 long long
#endif

#ifndef __ESCAPE__
#define __ESCAPE__(expression) (expression)
#endif
