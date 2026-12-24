import React, { useEffect, useRef } from 'react';
import { useNavigation } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { createStackNavigator } from '@react-navigation/stack';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { View, StyleSheet, Platform, Alert } from 'react-native';

import { HomeScreen, ControlScreen, PresetScreen, ScheduleScreen, SettingsScreen, CalibrationScreen } from '../screens';
import { RootTabParamList, RootStackParamList } from '../types';
import { useThemeColors } from '../hooks/useTheme';
import { useBlind } from '../context/BlindContext';

const Tab = createBottomTabNavigator<RootTabParamList>();
// 웹에서는 JS 기반 Stack, 모바일에서는 Native Stack 사용
const Stack = Platform.OS === 'web'
    ? createStackNavigator<RootStackParamList>()
    : createNativeStackNavigator<RootStackParamList>();

// 탭 아이콘 컴포넌트
interface TabIconProps {
    name: string;
    focused: boolean;
    color: string;
    size: number;
}

function TabIcon({ name, focused, color, size }: TabIconProps) {
    return (
        <View style={styles.iconContainer}>
            <MaterialCommunityIcons name={name as any} size={size} color={color} />
            {focused && <View style={[styles.indicator, { backgroundColor: color }]} />}
        </View>
    );
}

// 하단 탭 네비게이터
function TabNavigator() {
    const colors = useThemeColors();
    const { blindState, isSavingPreset } = useBlind();
    // TabNavigator는 스택의 'MainTabs' 화면이라, 여기서 얻는 navigation은 바깥 스택의 것이다.
    const navigation = useNavigation<any>();
    const prevConnectionRef = useRef(blindState.connection.status);

    // 연결이 끊기면 연결이 있어야 쓸 수 있는 화면(제어/프리셋/스케줄, 보정)에서 홈으로
    // 보낸다. 탭 전환은 연결 전부터 막고 있지만, 이미 그 화면에 들어가 있던 경우는
    // 끊긴 채로 남아 조작해도 아무것도 안 움직였다. 설정 화면은 연결 없이도 쓰므로 그대로 둔다.
    useEffect(() => {
        const prev = prevConnectionRef.current;
        const status = blindState.connection.status;
        prevConnectionRef.current = status;
        if (prev !== 'connected' || status === 'connected') return;

        const stackState = navigation.getState();
        const top = stackState?.routes?.[stackState.index ?? 0];
        if (top && top.name !== 'MainTabs') {
            // 보정 화면처럼 탭 위에 올라간 화면 -- 걷어내면서 홈 탭으로 이동
            navigation.popTo('MainTabs', { screen: 'Home' });
            return;
        }
        const tabState = top?.state;
        const currentTab = tabState?.routes?.[tabState.index ?? 0]?.name;
        if (currentTab === 'Control' || currentTab === 'Preset' || currentTab === 'Schedule') {
            navigation.navigate('MainTabs', { screen: 'Home' });
        }
    }, [blindState.connection.status, navigation]);

    // 프리셋 저장(모터 이동 대기 ~ 파이에 스냅샷 저장) 중에는 어느 탭으로도
    //못 넘어가게 막는다 -- 저장 도중 제어 화면 등으로 이동해서 위치를 또
    // 조작하면 어느 값이 실제로 저장될지 애매해지는 문제가 있었다.
    const guardSavingTabPress = (e: { preventDefault: () => void }) => {
        if (isSavingPreset) {
            e.preventDefault();
        }
    };

    // 설정 화면을 제외한 나머지(제어/프리셋/스케줄)는 전부 파이와의 BLE 연결이
    // 있어야 의미가 있어서, 연결 전에는 탭 전환 자체를 막고 홈에 붙잡아둔다.
    const guardTabPress = (e: { preventDefault: () => void }) => {
        if (isSavingPreset) {
            e.preventDefault();
            return;
        }
        if (blindState.connection.status !== 'connected') {
            e.preventDefault();
            Alert.alert('기기 연결 필요', '블라인드 기기와 연결한 뒤 다시 시도해주세요.');
        }
    };

    return (
        <Tab.Navigator
            screenOptions={{
                headerShown: false,
                tabBarActiveTintColor: colors.primary,
                tabBarInactiveTintColor: colors.textSecondary,
                tabBarStyle: [styles.tabBar, { backgroundColor: colors.surface }],
                tabBarLabelStyle: styles.tabLabel,
                tabBarItemStyle: styles.tabItem,
            }}
        >
            <Tab.Screen
                name="Home"
                component={HomeScreen}
                options={{
                    tabBarLabel: '홈',
                    tabBarIcon: ({ focused, color, size }) => (
                        <TabIcon name="home" focused={focused} color={color} size={size} />
                    ),
                }}
                listeners={{ tabPress: guardSavingTabPress }}
            />
            <Tab.Screen
                name="Control"
                component={ControlScreen}
                options={{
                    tabBarLabel: '제어',
                    tabBarIcon: ({ focused, color, size }) => (
                        <TabIcon name="tune-vertical" focused={focused} color={color} size={size} />
                    ),
                }}
                listeners={{ tabPress: guardTabPress }}
            />
            <Tab.Screen
                name="Preset"
                component={PresetScreen}
                options={{
                    tabBarLabel: '프리셋',
                    tabBarIcon: ({ focused, color, size }) => (
                        <TabIcon name="bookmark" focused={focused} color={color} size={size} />
                    ),
                }}
                listeners={{ tabPress: guardTabPress }}
            />
            <Tab.Screen
                name="Schedule"
                component={ScheduleScreen}
                options={{
                    tabBarLabel: '스케줄',
                    tabBarIcon: ({ focused, color, size }) => (
                        <TabIcon name="clock-outline" focused={focused} color={color} size={size} />
                    ),
                }}
                listeners={{ tabPress: guardTabPress }}
            />
            <Tab.Screen
                name="Settings"
                component={SettingsScreen}
                options={{
                    tabBarLabel: '설정',
                    tabBarIcon: ({ focused, color, size }) => (
                        <TabIcon name="cog" focused={focused} color={color} size={size} />
                    ),
                }}
                listeners={{ tabPress: guardSavingTabPress }}
            />
        </Tab.Navigator>
    );
}

// 메인 네비게이터
export default function AppNavigator() {
    return (
        <Stack.Navigator screenOptions={{ headerShown: false }}>
            <Stack.Screen name="MainTabs" component={TabNavigator} />
            <Stack.Screen name="Calibration" component={CalibrationScreen} />
        </Stack.Navigator>
    );
}

const styles = StyleSheet.create({
    tabBar: {
        position: 'absolute',
        backgroundColor: '#FFFFFF',
        borderTopWidth: 0,
        elevation: 24,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: -4 },
        shadowOpacity: 0.1,
        shadowRadius: 12,
        height: Platform.OS === 'ios' ? 88 : 70,
        paddingTop: 8,
        paddingBottom: Platform.OS === 'ios' ? 28 : 12,
        borderTopLeftRadius: 24,
        borderTopRightRadius: 24,
    },
    tabLabel: {
        fontSize: 11,
        fontWeight: '600',
        marginTop: 2,
    },
    tabItem: {
        paddingVertical: 4,
    },
    iconContainer: {
        alignItems: 'center',
        justifyContent: 'center',
    },
    indicator: {
        position: 'absolute',
        top: -8,
        width: 4,
        height: 4,
        borderRadius: 2,
    },
});
