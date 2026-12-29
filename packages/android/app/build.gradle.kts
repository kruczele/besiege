plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

android {
    namespace = "ai.besiege.android"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        applicationId = "ai.besiege.android"
        minSdk = 29
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
    }

    buildTypes {
        release {
            // Sideloaded, so any stable key will do. Android refuses an update
            // signed by another one: keep building on the same machine.
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

abstract class CopyXterm : DefaultTask() {
    @get:InputFiles
    abstract val sources: ConfigurableFileCollection

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @get:Inject
    abstract val fs: FileSystemOperations

    @TaskAction
    fun copy() {
        fs.sync {
            from(sources)
            into(outputDir.dir("terminal/vendor"))
        }
    }
}

val copyXterm = tasks.register<CopyXterm>("copyXterm") {
    val modules = rootProject.layout.projectDirectory.dir("node_modules")
    sources.from(
        modules.file("@xterm/xterm/lib/xterm.mjs"),
        modules.file("@xterm/xterm/css/xterm.css"),
        modules.file("@xterm/addon-fit/lib/addon-fit.mjs"),
        modules.file("@xterm/addon-web-links/lib/addon-web-links.mjs"),
        modules.file("@xterm/addon-webgl/lib/addon-webgl.mjs"),
        modules.file("jetbrains-mono/fonts/webfonts/JetBrainsMono-Regular.woff2"),
        modules.file("jetbrains-mono/fonts/webfonts/JetBrainsMono-Bold.woff2"),
    )
}

androidComponents {
    onVariants { variant ->
        variant.sources.assets?.addGeneratedSourceDirectory(copyXterm, CopyXterm::outputDir)
    }
}

dependencies {
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.material3)
    implementation(libs.activity.compose)
    implementation(libs.lifecycle.viewmodel.compose)
    implementation(libs.lifecycle.runtime.compose)
    implementation(libs.webkit)
    implementation(libs.okhttp)
    implementation(libs.serialization.json)
    implementation(libs.zxing.embedded)
    testImplementation(libs.junit)
}
