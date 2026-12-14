package com.autokal.caller.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

val BgDark = Color(0xFF0B1120)
val SurfaceDark = Color(0xFF131C31)
val CardDark = Color(0xFF18233A)
val IndigoAccent = Color(0xFF6366F1)
val EmeraldGreen = Color(0xFF10B981)
val CrimsonRed = Color(0xFFEF4444)
val AmberWarn = Color(0xFFF59E0B)
val TextPrimary = Color(0xFFF1F5F9)
val TextMuted = Color(0xFF94A3B8)

private val AutoKalDarkColors = darkColorScheme(
    primary = IndigoAccent,
    onPrimary = Color.White,
    secondary = EmeraldGreen,
    onSecondary = Color.White,
    error = CrimsonRed,
    background = BgDark,
    onBackground = TextPrimary,
    surface = SurfaceDark,
    onSurface = TextPrimary,
    surfaceVariant = CardDark,
    onSurfaceVariant = TextMuted,
)

@Composable
fun AutoKalTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = AutoKalDarkColors,
        content = content,
    )
}
