import React, { useEffect, useState } from 'react';
import { useBlind } from '../context/BlindContext';
import WindowHeightModal from './WindowHeightModal';

/**
 * 연결된 파이에 창문 높이가 없으면(새 설치) 화면과 상관없이 입력창을 자동으로 띄운다.
 * 판단 기준은 앱이 아니라 파이가 알려준 값이다(앱 재설치/다른 폰/파이 교체에도 정확).
 * "나중에"를 누르면 이번 연결 동안은 다시 띄우지 않고, 재연결하면 다시 확인한다.
 */
export default function InstallSetupPrompt() {
    const { blindState, installConfig, setWindowHeight } = useBlind();
    const [dismissed, setDismissed] = useState(false);
    const isConnected = blindState.connection.status === 'connected';

    useEffect(() => {
        if (!isConnected) setDismissed(false);
    }, [isConnected]);

    const needsSetup = isConnected && installConfig !== null && installConfig.heightMm === null;

    return (
        <WindowHeightModal
            visible={needsSetup && !dismissed}
            mode="initial"
            currentHeightMm={null}
            minAllowedMm={installConfig?.minAllowedMm ?? null}
            onClose={() => setDismissed(true)}
            onSubmit={setWindowHeight}
        />
    );
}
