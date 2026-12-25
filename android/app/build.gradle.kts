plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "cl.palabraclara.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "cl.palabraclara.app"
        minSdk = 26
        targetSdk = 35
        versionCode = (System.getenv("GITHUB_RUN_NUMBER") ?: "1").toInt()
        versionName = "4.10"
        // Solo teléfonos Android actuales (ARM): reduce el tamaño del APK
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a") }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.12.1")
    // WebRTC precompilado para Android (Apache 2.0): llamada nativa con cancelación de eco
    implementation("io.getstream:stream-webrtc-android:1.3.9")
}
