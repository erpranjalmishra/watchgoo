# Keep line numbers & source filename attributes cleanly for Play Console stack trace deobfuscation
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# Preserve only @JavascriptInterface entrypoints called from WebView JS; allow R8 to optimize everything else
-keepattributes JavascriptInterface,*Annotation*
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# XML-inflated custom WebView constructor (AAPT2 also emits keep rules for manifest components)
-keep class com.watchtogether.app.BackgroundWebView {
    public <init>(android.content.Context, android.util.AttributeSet);
}

-dontwarn javax.annotation.**
-dontwarn org.jetbrains.annotations.**
