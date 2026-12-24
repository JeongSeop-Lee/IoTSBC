import { MD3LightTheme, MD3DarkTheme } from 'react-native-paper';

// 커스텀 색상 팔레트 (라이트 모드 기준값)
// darkMode=false 일 때는 colors, true 일 때는 darkColors 를 그대로 사용한다.
// 화면/컴포넌트는 useThemeColors() 훅으로 이 팔레트를 받아서 스타일을 만든다 (src/hooks/useTheme.ts 참고).
export const colors = {
    primary: '#6366F1',         // Indigo
    primaryLight: '#818CF8',
    primaryDark: '#4F46E5',
    secondary: '#10B981',       // Emerald (성공/연결됨)
    secondaryLight: '#34D399',
    accent: '#F59E0B',          // Amber (경고)
    error: '#EF4444',           // Red (오류/끊김)
    background: '#F8FAFC',
    surface: '#FFFFFF',
    surfaceVariant: '#F1F5F9',
    text: '#1E293B',
    textSecondary: '#64748B',
    textDisabled: '#CBD5E1',
    border: '#E2E8F0',

    // 안내/경고/위험 배너용 옅은 배경 (다크모드에서는 진한 톤으로 반전)
    tintPrimaryBg: '#EEF2FF',
    tintWarningBg: '#FEF3C7',
    tintWarningBorder: '#FDE68A',
    tintWarningText: '#92400E',
    tintWarningIcon: '#B45309',

    // 블라인드 관련 색상
    blindUpper: '#6366F1',       // 상단 블라인드
    blindLowerFrame: '#8B5CF6',  // 하단 프레임
    blindLowerBlind: '#A78BFA',  // 하단 블라인드천

    // 상태 색상
    connected: '#10B981',
    connecting: '#F59E0B',
    disconnected: '#EF4444',
    moving: '#3B82F6',
};

export const darkColors = {
    ...colors,
    background: '#0F172A',
    surface: '#1E293B',
    surfaceVariant: '#334155',
    text: '#F8FAFC',
    textSecondary: '#94A3B8',
    textDisabled: '#475569',
    border: '#334155',

    tintPrimaryBg: '#1E1B4B',
    tintWarningBg: '#451A03',
    tintWarningBorder: '#78350F',
    tintWarningText: '#FCD34D',
    tintWarningIcon: '#FBBF24',
};

/** darkMode 값에 따라 라이트/다크 팔레트를 고른다. */
export function getColors(darkMode: boolean) {
    return darkMode ? darkColors : colors;
}

export type ThemeColors = typeof colors;

// React Native Paper 라이트 테마
export const lightTheme = {
    ...MD3LightTheme,
    colors: {
        ...MD3LightTheme.colors,
        primary: colors.primary,
        primaryContainer: colors.primaryLight,
        secondary: colors.secondary,
        secondaryContainer: colors.secondaryLight,
        background: colors.background,
        surface: colors.surface,
        surfaceVariant: colors.surfaceVariant,
        error: colors.error,
        onPrimary: '#FFFFFF',
        onSecondary: '#FFFFFF',
        onBackground: colors.text,
        onSurface: colors.text,
        outline: colors.border,
    },
    custom: colors,
};

// React Native Paper 다크 테마
export const darkTheme = {
    ...MD3DarkTheme,
    colors: {
        ...MD3DarkTheme.colors,
        primary: colors.primary,
        primaryContainer: colors.primaryDark,
        secondary: colors.secondary,
        secondaryContainer: colors.secondaryLight,
        background: darkColors.background,
        surface: darkColors.surface,
        surfaceVariant: darkColors.surfaceVariant,
        error: colors.error,
        onPrimary: '#FFFFFF',
        onSecondary: '#FFFFFF',
        onBackground: darkColors.text,
        onSurface: darkColors.text,
        outline: darkColors.border,
    },
    custom: darkColors,
};

// 공통 스타일
export const spacing = {
    xs: 4,
    sm: 8,
    md: 16,
    lg: 24,
    xl: 32,
    xxl: 48,
};

export const borderRadius = {
    sm: 8,
    md: 12,
    lg: 16,
    xl: 24,
    full: 9999,
};

export const typography = {
    h1: {
        fontSize: 28,
        fontWeight: '700' as const,
        lineHeight: 36,
    },
    h2: {
        fontSize: 24,
        fontWeight: '600' as const,
        lineHeight: 32,
    },
    h3: {
        fontSize: 20,
        fontWeight: '600' as const,
        lineHeight: 28,
    },
    body: {
        fontSize: 16,
        fontWeight: '400' as const,
        lineHeight: 24,
    },
    bodySmall: {
        fontSize: 14,
        fontWeight: '400' as const,
        lineHeight: 20,
    },
    caption: {
        fontSize: 12,
        fontWeight: '400' as const,
        lineHeight: 16,
    },
    button: {
        fontSize: 16,
        fontWeight: '600' as const,
        lineHeight: 24,
    },
};

export const shadows = {
    sm: {
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.05,
        shadowRadius: 2,
        elevation: 1,
    },
    md: {
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.1,
        shadowRadius: 4,
        elevation: 3,
    },
    lg: {
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.15,
        shadowRadius: 8,
        elevation: 5,
    },
};
