#define _GNU_SOURCE
#include <asm/prctl.h>
#include <cpuid.h>
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <stdint.h>
#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef ARCH_GET_XCOMP_PERM
#define ARCH_GET_XCOMP_PERM 0x1022
#endif

static uint64_t read_xcr0(void) {
  unsigned int eax = 0, ebx = 0, ecx = 0, edx = 0;
  if (!__get_cpuid(1, &eax, &ebx, &ecx, &edx) || (ecx & (1u << 27)) == 0) return 0;
  uint32_t low = 0, high = 0;
  __asm__ volatile("xgetbv" : "=a"(low), "=d"(high) : "c"(0));
  return ((uint64_t)high << 32) | low;
}

int main(void) {
#if !defined(__x86_64__)
  fprintf(stderr, "native CPU probe was not compiled for x86-64\n");
  return 2;
#else
  long configured = sysconf(_SC_NPROCESSORS_CONF);
  if (configured < 1 || configured > 1048576) {
    fprintf(stderr, "could not determine a safe configured CPU count\n");
    return 2;
  }
  int count = (int)configured;
  cpu_set_t *allowed = NULL;
  size_t set_size = 0;
  for (;;) {
    allowed = CPU_ALLOC(count);
    if (allowed == NULL) {
      fprintf(stderr, "could not allocate CPU affinity mask\n");
      return 2;
    }
    set_size = CPU_ALLOC_SIZE(count);
    CPU_ZERO_S(set_size, allowed);
    if (sched_getaffinity(0, set_size, allowed) == 0) break;
    int saved = errno;
    CPU_FREE(allowed);
    allowed = NULL;
    if (saved != EINVAL || count >= 1048576) {
      errno = saved;
      perror("sched_getaffinity");
      return 2;
    }
    count *= 2;
    if (count > 1048576) count = 1048576;
  }

  cpu_set_t *single = CPU_ALLOC(count);
  if (single == NULL) {
    CPU_FREE(allowed);
    fprintf(stderr, "could not allocate single-CPU affinity mask\n");
    return 2;
  }
  int emitted = 0;
  printf("[");
  for (int cpu = 0; cpu < count; ++cpu) {
    if (!CPU_ISSET_S(cpu, set_size, allowed)) continue;
    CPU_ZERO_S(set_size, single);
    CPU_SET_S(cpu, set_size, single);
    int status = pthread_setaffinity_np(pthread_self(), set_size, single);
    if (status != 0) {
      fprintf(stderr, "could not pin probe thread to logical CPU %d: %s\n", cpu, strerror(status));
      CPU_FREE(single);
      CPU_FREE(allowed);
      return 3;
    }
    uint64_t xcr0 = read_xcr0();
    unsigned long long permissions = 0;
    int permissionStatus = (int)syscall(SYS_arch_prctl, ARCH_GET_XCOMP_PERM, &permissions);
    int amxPermission = permissionStatus == 0 && (permissions & (1ULL << 18)) != 0;
    printf("%s{\"logical_id\":%d,\"xcr0\":\"0x%llx\",\"amx_tile_permission\":%s}",
      emitted ? "," : "", cpu, (unsigned long long)xcr0, amxPermission ? "true" : "false");
    emitted++;
  }
  printf("]\n");
  CPU_FREE(single);
  CPU_FREE(allowed);
  if (emitted == 0) {
    fprintf(stderr, "process affinity mask contains no CPUs\n");
    return 4;
  }
  return 0;
#endif
}
