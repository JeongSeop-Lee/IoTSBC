import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';

/* ═══════════════════════════════════════════
   로컬 알림 유틸 — 설정 화면의 "알림" 스위치가 켜져 있을 때
   BlindContext(스케줄 실행, 연결 상태 변경)에서 호출한다.
   ═══════════════════════════════════════════ */

// 앱이 켜져 있는 동안에도 알림이 화면에 뜨도록 핸들러 등록
Notifications.setNotificationHandler({
    handleNotification: async () => ({
        shouldShowAlert: true,
        shouldPlaySound: false,
        shouldSetBadge: false,
        // SDK 최신 버전 타입 호환용 (구버전에서는 무시됨)
        shouldShowBanner: true,
        shouldShowList: true,
    }),
});

let channelReady = false;

/** 알림 권한 요청 + (안드로이드) 알림 채널 생성. 이미 거부된 경우 false 반환 */
export async function ensureNotificationPermission(): Promise<boolean> {
    try {
        const { status: existing } = await Notifications.getPermissionsAsync();
        let status = existing;
        if (existing !== 'granted') {
            const { status: requested } = await Notifications.requestPermissionsAsync();
            status = requested;
        }

        if (Platform.OS === 'android' && !channelReady) {
            await Notifications.setNotificationChannelAsync('default', {
                name: '기본 알림',
                importance: Notifications.AndroidImportance.DEFAULT,
            });
            channelReady = true;
        }

        return status === 'granted';
    } catch (e) {
        console.error('[Notifications] 권한 요청 실패', e);
        return false;
    }
}

/** 즉시 발송되는 로컬 알림 (trigger: null) */
export async function sendLocalNotification(title: string, body: string): Promise<void> {
    try {
        await Notifications.scheduleNotificationAsync({
            content: { title, body },
            trigger: null,
        });
    } catch (e) {
        console.error('[Notifications] 알림 전송 실패', e);
    }
}
