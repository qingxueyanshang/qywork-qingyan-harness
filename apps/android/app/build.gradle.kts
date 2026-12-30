import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val repository = rootDir.resolve("../..").canonicalFile

// 版本号的唯一来源是仓库根的 VERSION，此处不写入任何版本字面量。
val release = repository.resolve("VERSION").readText().trim()
val releaseCode = release.split('.').map(String::toInt).let { (major, minor, patch) ->
    major * 1_000_000 + minor * 1_000 + patch
}

// 显式构建号是系统安装序号，产品版本仍取 VERSION。
val buildNumber = providers.gradleProperty("qywork.build").orNull?.let { raw ->
    require(raw.matches(Regex("[1-9][0-9]{0,9}")) && raw.toLong() <= 2_100_000_000L) { "构建号无效" }
    raw.toInt()
}
val updateChannel = providers.gradleProperty("qywork.channel").getOrElse("stable")
require(updateChannel == "stable" || (updateChannel == "preview" && buildNumber != null)) { "更新通道无效" }
val previewToken = if (updateChannel == "preview") {
    providers.environmentVariable("QYWORK_PREVIEW_TOKEN").getOrElse("").also {
        require(it.matches(Regex("[a-f0-9]{64}"))) { "内测读取凭据无效" }
    }
} else ""
val webPublicKey = if (buildNumber != null) {
    providers.environmentVariable("QYWORK_WEB_PUBLIC_KEY").getOrElse("").also {
        require(it.matches(Regex("[A-Za-z0-9+/]{122}=="))) { "界面验签公钥无效" }
    }
} else ""

// 由 scripts/build.ts 准备：`jniLibs/<abi>/libbun.so` 与 `assets/sidecar.{zip,id}`。
val runtime = file(
    providers.gradleProperty("qywork.runtime").orNull
        ?: error("缺少 -Pqywork.runtime，请使用 bun run apps/android/scripts/build.ts 构建"),
)

// 签名信息只从仓库之外传入的文件读取，见 README。
val signing = providers.gradleProperty("qywork.signing").orNull?.let { path ->
    Properties().apply { file(path).inputStream().use(::load) }
}

android {
    namespace = "dev.qywork.android"
    compileSdk = 36
    buildToolsVersion = "36.0.0"

    defaultConfig {
        applicationId = "dev.qywork.android"
        // Bun 的安卓构建要求 API 28。
        minSdk = 28
        targetSdk = 36
        versionCode = buildNumber ?: releaseCode
        versionName = release
        manifestPlaceholders["updateChannel"] = updateChannel
        buildConfigField("String", "UPDATE_CHANNEL", "\"$updateChannel\"")
        buildConfigField("String", "PREVIEW_TOKEN", "\"$previewToken\"")
        buildConfigField("String", "WEB_PUBLIC_KEY", "\"$webPublicKey\"")
        manifestPlaceholders["webKey"] = webPublicKey.ifEmpty { "none" }
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    signingConfigs {
        if (signing != null) {
            create("distribution") {
                storeFile = file(signing.getProperty("storeFile"))
                storePassword = signing.getProperty("storePassword")
                keyAlias = signing.getProperty("keyAlias")
                keyPassword = signing.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        // 测试包：独立包名与数据目录，可调试，允许指定隔离的云端入口。
        debug {
            applicationIdSuffix = ".lab"
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("distribution")
        }
    }

    splits {
        abi {
            isEnable = true
            reset()
            include("arm64-v8a", "x86_64")
            isUniversalApk = false
        }
    }

    sourceSets["main"].apply {
        jniLibs.srcDir(runtime.resolve("jniLibs"))
        assets.srcDir(runtime.resolve("assets"))
    }

    packaging {
        jniLibs {
            // Bun 是可执行文件，须由安装程序解压到 nativeLibraryDir 后才能启动。
            useLegacyPackaging = true
            // 运行时的字节保持与发行方一致。
            keepDebugSymbols += "**/*.so"
        }
    }

    // 内层压缩包已压缩，不重复压缩。
    androidResources { noCompress += "zip" }

    buildFeatures { buildConfig = true }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        abortOnError = true
        // 依赖版本按仓库固定，升级单独进行。
        disable += setOf("GradleDependency", "AndroidGradlePluginVersion", "NewerVersionAvailable", "OldTargetApi")
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
        allWarningsAsErrors.set(true)
    }
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.lifecycle:lifecycle-process:2.9.2")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.9.2")
    implementation("androidx.lifecycle:lifecycle-service:2.9.2")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")

    testImplementation("junit:junit:4.13.2")
    // 单元测试在 JVM 上运行，安卓的 org.json 只有桩实现。
    testImplementation("org.json:json:20240303")

    androidTestImplementation("androidx.test:runner:1.7.0")
    androidTestImplementation("androidx.test.ext:junit-ktx:1.3.0")
}
