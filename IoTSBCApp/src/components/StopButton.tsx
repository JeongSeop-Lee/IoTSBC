import React from 'react';
import { Text, StyleSheet, TouchableOpacity, StyleProp, ViewStyle } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useBlind } from '../context/BlindContext';
import { spacing, borderRadius, typography } from '../styles/theme';

interface StopButtonProps {
    /** 화면마다 다른 바깥 여백 등을 덧붙일 때 사용 */
    style?: StyleProp<ViewStyle>;
}

/**
 * 긴급 정지 버튼 -- 모든 블라인드에 정지 명령을 보낸다.
 * 멈추기만 하는 명령이라 잘못 눌러도 손해가 없으므로 확인 없이 바로 보낸다.
 * 전송이 끝내 실패하면 stopAll이 경고창을 띄운다.
 */
export default function StopButton({ style }: StopButtonProps) {
    const { stopAll } = useBlind();

    return (
        <TouchableOpacity
            style={[styles.button, style]}
            onPress={() => { stopAll(); }}
            accessibilityRole="button"
            accessibilityLabel="긴급 정지"
        >
            <MaterialCommunityIcons name="stop-circle" size={24} color="#FFF" />
            <Text style={styles.text}>긴급 정지</Text>
        </TouchableOpacity>
    );
}

const styles = StyleSheet.create({
    button: {
        flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
        backgroundColor: '#EF4444', borderRadius: borderRadius.md,
        padding: spacing.md, gap: spacing.sm,
        shadowColor: '#EF4444', shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.3, shadowRadius: 8, elevation: 4,
    },
    text: { color: '#FFFFFF', fontSize: typography.button.fontSize, fontWeight: '700' },
});
