cmake_minimum_required(VERSION 3.25)
project(forge_openappsec_nginx_attachment LANGUAGES C CXX)

if(NOT DEFINED FORGE_UPSTREAM_DIR OR NOT IS_DIRECTORY "${FORGE_UPSTREAM_DIR}")
    message(FATAL_ERROR "FORGE_UPSTREAM_DIR must point to the pinned open-appsec attachment source")
endif()

set(CMAKE_C_STANDARD 11)
set(CMAKE_CXX_STANDARD 11)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

list(APPEND CMAKE_MODULE_PATH "${FORGE_UPSTREAM_DIR}/cmake")
find_package(PkgConfig REQUIRED)
find_package(Brotli REQUIRED MODULE COMPONENTS decoder encoder common)
find_package(ZLIB REQUIRED)

include_directories(
    "${FORGE_UPSTREAM_DIR}/external"
    "${FORGE_UPSTREAM_DIR}/core/include/attachments"
)

# Build only the source libraries and NGINX attachment. Do not configure
# upstream's host-mutating package installers, Docker images or other adapters.
add_subdirectory("${FORGE_UPSTREAM_DIR}/core/shmem_ipc" "${CMAKE_BINARY_DIR}/core-shmem-ipc")
add_subdirectory("${FORGE_UPSTREAM_DIR}/core/shmem_ipc_2" "${CMAKE_BINARY_DIR}/core-shmem-ipc-2")
add_subdirectory("${FORGE_UPSTREAM_DIR}/core/compression" "${CMAKE_BINARY_DIR}/core-compression")
add_subdirectory("${FORGE_UPSTREAM_DIR}/core/attachments" "${CMAKE_BINARY_DIR}/core-attachments")
add_subdirectory("${FORGE_UPSTREAM_DIR}/attachments/nginx" "${CMAKE_BINARY_DIR}/attachments-nginx")
