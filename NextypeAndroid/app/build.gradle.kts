import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val keystorePropertiesFile = rootProject.file("keystore.properties")
val keystoreProperties = Properties()
if (keystorePropertiesFile.exists()) {
    keystorePropertiesFile.inputStream().use { keystoreProperties.load(it) }
}

// Signing: 环境变量优先，keystore.properties 兜底
val resolvedStoreFile: String? = System.getenv("NEXTYPE_STORE_FILE") ?: keystoreProperties["storeFile"] as String?
val resolvedStorePassword: String? = System.getenv("NEXTYPE_STORE_PASSWORD") ?: keystoreProperties["storePassword"] as String?
val resolvedKeyAlias: String? = System.getenv("NEXTYPE_KEY_ALIAS") ?: keystoreProperties["keyAlias"] as String?
val resolvedKeyPassword: String? = System.getenv("NEXTYPE_KEY_PASSWORD") ?: keystoreProperties["keyPassword"] as String?
val sourceCommit = providers.environmentVariable("NEXTYPE_SOURCE_COMMIT").orElse(
    providers.provider {
        val process = ProcessBuilder("git", "rev-parse", "HEAD")
            .directory(rootProject.projectDir.parentFile)
            .redirectErrorStream(true)
            .start()
        val output = process.inputStream.bufferedReader().use { it.readText() }.trim()
        check(process.waitFor() == 0) {
            "无法读取源码提交；请设置 NEXTYPE_SOURCE_COMMIT"
        }
        output
    }
).get().also {
    require(it.matches(Regex("^[0-9a-f]{40}$"))) {
        "NEXTYPE_SOURCE_COMMIT 必须是 40 位小写 Git SHA"
    }
}

android {
    namespace = "com.nextype.android"
    compileSdk = 35

    buildFeatures {
        buildConfig = true
    }

    signingConfigs {
        if (resolvedStoreFile != null && resolvedStorePassword != null &&
            resolvedKeyAlias != null && resolvedKeyPassword != null) {
            create("release") {
                storeFile = file(resolvedStoreFile)
                storePassword = resolvedStorePassword
                keyAlias = resolvedKeyAlias
                keyPassword = resolvedKeyPassword
            }
        }
    }

    defaultConfig {
        applicationId = "com.nextype.app"
        minSdk = 24
        targetSdk = 35
        versionCode = 20001
        versionName = "2.0.1"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        buildConfigField("String", "RELAY_URL", "\"wss://nextypeapi.yuanfengai.cn:8444\"")
        manifestPlaceholders["sourceCommit"] = sourceCommit
    }

    buildTypes {
        debug {
            // 端到端测试用：传入 -PnextypeE2eRelayUrl=ws://10.0.2.2:8444 让调试包连本地中继，
            // 见 test/e2e-app/run-android.sh。不传时调试包与正式包一样连生产中继。
            (project.findProperty("nextypeE2eRelayUrl") as String?)?.let { url ->
                buildConfigField("String", "RELAY_URL", "\"$url\"")
            }
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (resolvedStoreFile != null && signingConfigs.findByName("release") != null) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    kotlinOptions {
        jvmTarget = "1.8"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.12.0")
    implementation("androidx.appcompat:appcompat:1.6.1")
    implementation("com.google.android.material:material:1.11.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.6.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.7.3")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("androidx.security:security-crypto:1.1.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.5")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.1")
}
