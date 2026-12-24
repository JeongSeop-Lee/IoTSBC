import { useMemo } from 'react';
import { useBlind } from '../context/BlindContext';
import { getColors, ThemeColors } from '../styles/theme';

/**
 * 설정 화면의 "다크 모드" 스위치(settings.darkMode)에 따라 현재 팔레트를 돌려준다.
 * 화면/컴포넌트는 이 훅으로 받은 colors 를 참조해서 스타일을 만들어야 다크모드에 반응한다.
 *
 * 사용 예:
 *   const colors = useThemeColors();
 *   const styles = useMemo(() => createStyles(colors), [colors]);
 */
export function useThemeColors(): ThemeColors {
    const { settings } = useBlind();
    return useMemo(() => getColors(settings.darkMode), [settings.darkMode]);
}

/** StatusBar / Paper 등 "light" | "dark" 문자열이 필요한 곳에서 사용 */
export function useIsDarkMode(): boolean {
    const { settings } = useBlind();
    return settings.darkMode;
}
