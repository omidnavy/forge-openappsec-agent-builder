#include <stdio.h>
#include <string.h>
#include <zlib.h>
#include <jemalloc/jemalloc.h>

int main(void) {
    const char *runtime_zlib_version = zlibVersion();
    if (strncmp(runtime_zlib_version, "1.4", 3) != 0) return 10;

    const char *jemalloc_version = NULL;
    size_t version_size = sizeof(jemalloc_version);
    if (mallctl("version", &jemalloc_version, &version_size, NULL, 0) != 0 ||
        jemalloc_version == NULL || strncmp(jemalloc_version, "5.4.0", 5) != 0) {
        return 11;
    }

    const unsigned char input[] = "System Atlas Forge provider handoff";
    unsigned char compressed[128];
    unsigned char output[128];
    uLongf compressed_size = sizeof(compressed);
    uLongf output_size = sizeof(output);
    if (compress2(compressed, &compressed_size, input, sizeof(input), Z_BEST_SPEED) != Z_OK) return 12;
    if (uncompress(output, &output_size, compressed, compressed_size) != Z_OK) return 13;
    if (output_size != sizeof(input) || memcmp(input, output, sizeof(input)) != 0) return 14;

    void *allocation = mallocx(256, MALLOCX_ZERO);
    if (allocation == NULL) return 15;
    dallocx(allocation, 0);

    printf("zlib=%s; jemalloc=%s; compression=ok; allocation=ok\n", runtime_zlib_version, jemalloc_version);
    return 0;
}
