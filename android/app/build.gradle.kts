plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.watchtogether.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.novatrail.watchgo"
        minSdk = 24
        targetSdk = 36
        versionCode = 13
        versionName = "1.6.5"
        setProperty("archivesBaseName", "WatchTogether-Android")
    }

    val releaseKeystoreFile = rootProject.file("watchtogether-release.jks")
    signingConfigs {
        if (releaseKeystoreFile.exists()) {
            create("release") {
                storeFile = releaseKeystoreFile
                storePassword = System.getenv("WT_KEYSTORE_PASS") ?: "watchtogether123"
                keyAlias = System.getenv("WT_KEY_ALIAS") ?: "watchtogether"
                keyPassword = System.getenv("WT_KEY_PASS") ?: "watchtogether123"
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            if (releaseKeystoreFile.exists()) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    bundle {
        abi {
            enableSplit = true
        }
        density {
            enableSplit = true
        }
        language {
            enableSplit = true
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.webkit:webkit:1.12.1")
}
