plugins {
    id("com.android.application") version "8.13.0" apply false
    id("org.jetbrains.kotlin.android") version "2.2.20" apply false
}

// 产物与中间文件统一写入仓库的 `.tmp/`，源码目录中不产生构建目录。
val output = rootDir.resolve("../../.tmp/android/build").canonicalFile
layout.buildDirectory.set(output.resolve("root"))
subprojects { layout.buildDirectory.set(output.resolve(name)) }
