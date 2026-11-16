cmake_minimum_required(VERSION 3.20)
project(vice_core CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

add_library(vice STATIC
  src/kernels.cpp
  src/forward.cpp
  src/descriptors.cpp
  src/regularization.cpp
  src/ibp.cpp
  src/noisy.cpp
  src/progressive.cpp
  src/burst.cpp
  src/color.cpp
  src/dither.cpp
  src/api.cpp
)
target_include_directories(vice PUBLIC include PRIVATE src)
option(VICE_AVX2 "Enable AVX2 for the native vice library (MSVC /arch:AVX2)" ON)
if (MSVC)
  target_compile_options(vice PRIVATE /W4)
  add_definitions(-D_USE_MATH_DEFINES)
  if (VICE_AVX2)
    include(CheckCXXCompilerFlag)
    check_cxx_compiler_flag("/arch:AVX2" HAVE_MSVC_AVX2)
    if (HAVE_MSVC_AVX2)
      target_compile_options(vice PRIVATE /arch:AVX2)
    endif()
  endif()
else()
  target_compile_options(vice PRIVATE -Wall -Wextra)
endif()

add_executable(vice_tests tests/test_all.cpp)
target_link_libraries(vice_tests PRIVATE vice)

add_executable(vice_upscale apps/vice_upscale.cpp)
target_link_libraries(vice_upscale PRIVATE vice)

add_executable(vice_burst apps/vice_burst.cpp)
target_link_libraries(vice_burst PRIVATE vice)
