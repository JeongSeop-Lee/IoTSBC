import React, { useEffect } from 'react';
import { StatusBar } from 'expo-status-bar';
import { NavigationContainer, DefaultTheme as NavLightTheme, DarkTheme as NavDarkTheme } from '@react-navigation/native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { PaperProvider } from 'react-native-paper';

import * as NavigationBar from 'expo-navigation-bar';

import { BlindProvider } from './src/context/BlindContext';
import { useIsDarkMode } from './src/hooks/useTheme';
import AppNavigator from './src/navigation/AppNavigator';
import InstallSetupPrompt from './src/components/InstallSetupPrompt';
import { lightTheme, darkTheme, colors, darkColors } from './src/styles/theme';

/**
 * BlindProvider 안쪽에 있어야 useIsDarkMode()(=설정의 다크모드 스위치)를 읽을 수 있다.
 * Paper 테마 / 내비게이션 테마 / 상태바 스타일을 여기서 한 번에 전환한다.
 */
function ThemedApp() {
    const isDark = useIsDarkMode();

    useEffect(() => {
        const hideNavigationBar = async () => {
            await NavigationBar.setVisibilityAsync("hidden");
            await NavigationBar.setBehaviorAsync("overlay-swipe");
        };
        hideNavigationBar();
    }, []);

    const navTheme = isDark
        ? {
              ...NavDarkTheme,
              colors: {
                  ...NavDarkTheme.colors,
                  background: darkColors.background,
                  card: darkColors.surface,
                  text: darkColors.text,
                  border: darkColors.border,
                  primary: darkColors.primary,
              },
          }
        : {
              ...NavLightTheme,
              colors: {
                  ...NavLightTheme.colors,
                  background: colors.background,
                  card: colors.surface,
                  text: colors.text,
                  border: colors.border,
                  primary: colors.primary,
              },
          };

    return (
        <PaperProvider theme={isDark ? darkTheme : lightTheme}>
            <NavigationContainer theme={navTheme}>
                <StatusBar style={isDark ? 'light' : 'dark'} />
                <AppNavigator />
                {/* 새 설치(파이에 창문 높이 없음)면 어느 화면에서든 입력창을 띄운다 */}
                <InstallSetupPrompt />
            </NavigationContainer>
        </PaperProvider>
    );
}

export default function App() {
    return (
        <GestureHandlerRootView style={{ flex: 1 }}>
            <SafeAreaProvider>
                <BlindProvider>
                    <ThemedApp />
                </BlindProvider>
            </SafeAreaProvider>
        </GestureHandlerRootView>
    );
}
