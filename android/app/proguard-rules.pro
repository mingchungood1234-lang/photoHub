# PhotoHub Compressor — ProGuard / R8 Rules for Release Builds

# Keep PhotoHub data models, auth, and API client DTOs
-keep class com.photohub.compressor.data.** { *; }
-keep class com.photohub.compressor.auth.** { *; }
-keep class com.photohub.compressor.network.** { *; }
-keep class com.photohub.compressor.background.PhotoUploadWorker { *; }

# Keep Kotlin reflection/metadata annotations used by serialization & coroutines
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,RuntimeVisibleAnnotations
-keep class kotlin.Metadata { *; }
-keepclassmembers class * {
    @kotlinx.serialization.** <fields>;
    @kotlinx.serialization.** <methods>;
}

# OkHttp / Okio
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn javax.annotation.**
-dontwarn org.conscrypt.**
-dontwarn org.openjsse.**
-dontwarn org.bouncycastle.**
-keepnames class okhttp3.internal.publicsuffix.PublicSuffixDatabase

# Retrofit / Gson (safe keep rules if added or transitive)
-dontwarn retrofit2.**
-keepattributes Exceptions,InnerClasses,Signature,Deprecated,SourceFile,LineNumberTable
-keep class com.google.gson.** { *; }

# Coroutines
-keepnames class kotlinx.coroutines.internal.MainDispatcherFactory {}
-keepnames class kotlinx.coroutines.CoroutineExceptionHandler {}
-keepclassmembers class kotlinx.coroutines.** {
    volatile <fields>;
}

# Media3 / ExoPlayer & MapLibre
-dontwarn androidx.media3.**
-dontwarn org.maplibre.**
-keep class org.maplibre.android.** { *; }
