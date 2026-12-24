import React, { useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, Alert } from 'react-native';
import { Swipeable } from 'react-native-gesture-handler';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useBlind } from '../context/BlindContext';
import { Header, ScheduleEditor } from '../components';
import { Schedule } from '../types';
import { formatDays } from '../services/scheduleEngine';
import { spacing, borderRadius, typography, ThemeColors } from '../styles/theme';
import { useThemeColors } from '../hooks/useTheme';

/** 편집 상태: null = 목록, { schedule: null } = 새로 추가 */
type EditorState = { schedule: Schedule | null } | null;

export default function ScheduleScreen() {
    const colors = useThemeColors();
    const styles = useMemo(() => createStyles(colors), [colors]);

    const insets = useSafeAreaInsets();
    const { blindState, presets, schedules, addSchedule, updateSchedule, deleteSchedule, toggleSchedule } =
        useBlind();

    const [editor, setEditor] = useState<EditorState>(null);

    // 안드로이드 알람 앱처럼 헤더의 "편집" 버튼으로 다중 선택 모드에 들어가서
    // 체크박스로 여러 개를 골라 한 번에 지우는 방식 — 스와이프 삭제(단건)와는 별개 기능.
    const [selectionMode, setSelectionMode] = useState(false);
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

    const sortedSchedules = useMemo(() => {
        return [...schedules].sort((a, b) => {
            if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
            return a.time.localeCompare(b.time);
        });
    }, [schedules]);

    // 스케줄도 프리셋과 마찬가지로 라즈베리파이에 저장된다. BLE가 끊겨 있으면
    // 편집/추가해도 파이에 반영할 방법이 없으므로, 편집 화면에 들어가기 전에 막는다.
    const requireConnection = () => {
        if (blindState.connection.status !== 'connected') {
            Alert.alert('기기 연결 필요', '블라인드 기기와 연결한 뒤 다시 시도해주세요.');
            return false;
        }
        return true;
    };
    const openEditor = (state: EditorState) => {
        if (!requireConnection()) return;
        setEditor(state);
    };

    const enterSelectionMode = () => {
        setSelectionMode(true);
        setSelectedIds(new Set());
    };
    const exitSelectionMode = () => {
        setSelectionMode(false);
        setSelectedIds(new Set());
    };
    const toggleSelected = (id: string) => {
        setSelectedIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };
    const handleDeleteSelected = () => {
        if (selectedIds.size === 0) return;
        Alert.alert(
            '스케줄 삭제',
            `선택한 ${selectedIds.size}개 스케줄을 삭제할까요?`,
            [
                { text: '취소', style: 'cancel' },
                {
                    text: '삭제',
                    style: 'destructive',
                    onPress: () => {
                        selectedIds.forEach((id) => deleteSchedule(id));
                        exitSelectionMode();
                    },
                },
            ],
        );
    };

    const handleSave = (draft: Omit<Schedule, 'id'> & { id?: string }) => {
        if (draft.id) {
            const { id, ...rest } = draft;
            updateSchedule({ id, ...rest });
        } else {
            const { id: _ignored, ...rest } = draft;
            addSchedule(rest);
        }
        setEditor(null);
    };

    // 아이폰 알람 앱처럼 왼쪽으로 슬어서 나온 삭제 버튼을 누르면 그 즉시 지운다 — 스와이프
    // 자체가 "실수로는 안 눌리는 두 단계 동작"이라, 그 위에 확인 Alert까지 얹으면 오히려
    // 실제 iOS 삭제 동작과 다르게 번거로워진다.
    const swipeableRefs = useRef<Record<string, Swipeable | null>>({});
    const closeOtherSwipes = (exceptId: string) => {
        Object.entries(swipeableRefs.current).forEach(([id, ref]) => {
            if (id !== exceptId) ref?.close();
        });
    };
    const handleSwipeDelete = (schedule: Schedule) => {
        swipeableRefs.current[schedule.id]?.close();
        deleteSchedule(schedule.id);
    };

    /** 목록 카드에 보여줄 한 줄 요약 — 실행할 프리셋 이름 */
    const describeAction = (schedule: Schedule) => {
        const preset = presets.find((p) => p.id === schedule.presetId);
        return preset ? preset.name : '삭제된 프리셋';
    };

    /* ── 편집/추가 화면 ── */
    if (editor) {
        return (
            <ScheduleEditor
                schedule={editor.schedule}
                presets={presets}
                onSave={handleSave}
                onCancel={() => setEditor(null)}
            />
        );
    }

    /* ── 목록 화면 ── */
    return (
        <View style={styles.container}>
            <Header
                title="스케줄"
                subtitle={
                    schedules.length === 0
                        ? '자동 블라인드 제어'
                        : selectionMode
                        ? `${selectedIds.size}개 선택됨`
                        : undefined
                }
                rightActions={
                    selectionMode
                        ? [
                              {
                                  icon: 'delete',
                                  onPress: handleDeleteSelected,
                                  disabled: selectedIds.size === 0,
                              },
                              { icon: 'close', onPress: exitSelectionMode },
                          ]
                        : schedules.length === 0
                        ? [{ icon: 'plus', onPress: () => openEditor({ schedule: null }) }]
                        : [
                              { label: '편집', onPress: enterSelectionMode },
                              { icon: 'plus', onPress: () => openEditor({ schedule: null }) },
                          ]
                }
            />

            <ScrollView
                style={styles.content}
                contentContainerStyle={[styles.scrollContent, { paddingBottom: insets.bottom + 80 }]}
            >
                {blindState.connection.status !== 'connected' && schedules.length > 0 && (
                    <View style={styles.warningCard}>
                        <MaterialCommunityIcons name="bluetooth-off" size={16} color={colors.tintWarningIcon} />
                        <Text style={styles.warningText}>기기 연결 안 됨 — 자동 실행되지 않습니다</Text>
                    </View>
                )}

                {sortedSchedules.length === 0 ? (
                    <View style={styles.emptyState}>
                        <MaterialCommunityIcons name="clock-outline" size={64} color={colors.textDisabled} />
                        <Text style={styles.emptyTitle}>스케줄이 없습니다</Text>
                        <Text style={styles.emptyText}>+ 버튼을 눌러 새 스케줄을 추가하세요</Text>
                        <TouchableOpacity
                            style={styles.emptyButton}
                            onPress={() => openEditor({ schedule: null })}
                        >
                            <MaterialCommunityIcons name="plus" size={18} color="#FFFFFF" />
                            <Text style={styles.emptyButtonText}>스케줄 추가</Text>
                        </TouchableOpacity>
                    </View>
                ) : (
                    sortedSchedules.map((schedule) => {
                        const selected = selectedIds.has(schedule.id);

                        // ⚠️ 편집 영역과 토글 버튼을 하나의 TouchableOpacity 안에 중첩시켰더니
                        // (안쪽 토글을 감싸는 TouchableOpacity를 바깥 카드 TouchableOpacity
                        // 안에 넣는 구조), 안드로이드에서 중첩된 터치 영역은 바깥쪽이 터치를
                        // 가로채는 경우가 있어 토글 버튼의 빈 공간(모양 밖)을 누르면 편집으로
                        // 새는 문제가 계속됐다. 그래서 중첩을 아예 없애고, 편집 영역(왼쪽)과
                        // 토글 버튼(오른쪽)을 중첩 없는 형제(sibling) 요소로 완전히 분리한다 --
                        // 바깥은 이제 그냥 View(터치 없음)이고, 그 안에 독립된
                        // TouchableOpacity 두 개가 나란히 있을 뿐이라 애매함 자체가 없다.
                        const card = (
                            <View style={[styles.scheduleCard, !schedule.enabled && styles.scheduleCardDisabled]}>
                                <TouchableOpacity
                                    activeOpacity={0.7}
                                    onPress={() =>
                                        selectionMode ? toggleSelected(schedule.id) : openEditor({ schedule })
                                    }
                                    style={styles.scheduleCardMain}
                                >
                                    {selectionMode && (
                                        <MaterialCommunityIcons
                                            name={selected ? 'checkbox-marked-circle' : 'checkbox-blank-circle-outline'}
                                            size={22}
                                            color={selected ? '#6366F1' : colors.textDisabled}
                                            style={styles.selectIcon}
                                        />
                                    )}
                                    <View style={styles.scheduleMain}>
                                        <Text style={[styles.timeText, !schedule.enabled && styles.textDisabled]}>
                                            {schedule.time}
                                        </Text>
                                        <Text style={[styles.subText, !schedule.enabled && styles.textDisabled]}>
                                            {describeAction(schedule)} · {formatDays(schedule.days)}
                                        </Text>
                                    </View>
                                </TouchableOpacity>
                                {!selectionMode && (
                                    <TouchableOpacity
                                        activeOpacity={0.7}
                                        onPress={() => toggleSchedule(schedule.id)}
                                        style={styles.scheduleToggleColumn}
                                    >
                                        <View style={[
                                            styles.scheduleToggleTrack,
                                            { backgroundColor: schedule.enabled ? '#6366F1' : colors.border },
                                        ]}>
                                            <View style={[
                                                styles.scheduleToggleThumb,
                                                { backgroundColor: colors.background },
                                                schedule.enabled && styles.scheduleToggleThumbOn,
                                            ]} />
                                        </View>
                                    </TouchableOpacity>
                                )}
                            </View>
                        );

                        // 선택 모드에서는 스와이프 삭제를 끄고(제스처 충돌 방지) 체크박스로만 조작한다.
                        if (selectionMode) {
                            return <View key={schedule.id}>{card}</View>;
                        }

                        return (
                            <Swipeable
                                key={schedule.id}
                                ref={(ref) => {
                                    swipeableRefs.current[schedule.id] = ref;
                                }}
                                onSwipeableWillOpen={() => closeOtherSwipes(schedule.id)}
                                overshootRight={false}
                                rightThreshold={40}
                                renderRightActions={() => (
                                    <TouchableOpacity
                                        style={styles.deleteAction}
                                        activeOpacity={0.8}
                                        onPress={() => handleSwipeDelete(schedule)}
                                    >
                                        <MaterialCommunityIcons name="delete" size={22} color="#FFFFFF" />
                                        <Text style={styles.deleteActionText}>삭제</Text>
                                    </TouchableOpacity>
                                )}
                            >
                                {card}
                            </Swipeable>
                        );
                    })
                )}
            </ScrollView>
        </View>
    );
}

function createStyles(colors: ThemeColors) {
    return StyleSheet.create({
        container: {
            flex: 1,
            backgroundColor: colors.background,
        },
        content: {
            flex: 1,
        },
        scrollContent: {
            padding: spacing.md,
        },
        warningCard: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
            backgroundColor: colors.tintWarningBg,
            borderRadius: borderRadius.md,
            padding: spacing.sm + 2,
            marginBottom: spacing.md,
        },
        warningText: {
            flex: 1,
            fontSize: typography.caption.fontSize,
            color: colors.tintWarningText,
            lineHeight: 17,
        },
        emptyState: {
            alignItems: 'center',
            paddingVertical: spacing.xxl,
        },
        emptyTitle: {
            fontSize: typography.h3.fontSize,
            fontWeight: '600',
            color: colors.textSecondary,
            marginTop: spacing.md,
        },
        emptyText: {
            fontSize: typography.body.fontSize,
            color: colors.textDisabled,
            marginTop: spacing.sm,
        },
        emptyButton: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.xs,
            marginTop: spacing.lg,
            paddingHorizontal: spacing.lg,
            paddingVertical: spacing.sm + 2,
            borderRadius: borderRadius.full,
            backgroundColor: '#6366F1',
        },
        emptyButtonText: {
            fontSize: typography.bodySmall.fontSize,
            fontWeight: '600',
            color: '#FFFFFF',
        },
        // 편집 영역(scheduleCardMain)과 토글 버튼(scheduleToggleColumn)이 이
        // 카드 안에서 중첩 없는 형제로 나란히 놓인다 -- 그래서 이 카드 자체는
        // padding 없는 순수 컨테이너(View, 터치 없음)이고, 각 영역이 자기
        // padding을 알아서 갖는다.
        scheduleCard: {
            flexDirection: 'row',
            alignItems: 'stretch',
            backgroundColor: colors.surface,
            borderRadius: borderRadius.lg,
            marginBottom: spacing.sm,
            shadowColor: '#000',
            shadowOffset: { width: 0, height: 2 },
            shadowOpacity: 0.05,
            shadowRadius: 4,
            elevation: 2,
        },
        scheduleCardDisabled: {
            backgroundColor: colors.background,
            opacity: 0.8,
        },
        // 편집 트리거(왼쪽) -- 카드 안 남는 공간을 전부 차지(flex:1)하고, 예전
        // scheduleCard가 갖던 padding을 그대로 옮겨왔다.
        scheduleCardMain: {
            flex: 1,
            flexDirection: 'row',
            alignItems: 'center',
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.sm + 4,
        },
        scheduleMain: {
            flex: 1,
        },
        // 토글 버튼(오른쪽) -- scheduleCardMain과 중첩 없는 형제라, 이 박스
        // 전체가 곧 터치 영역이라는 게 애매함 없이 그대로 보장된다. alignItems:
        // 'stretch'인 부모 안에서 별도 지정 없이도 카드 전체 높이를 자동으로
        // 채운다.
        scheduleToggleColumn: {
            minWidth: 90,
            paddingHorizontal: spacing.md,
            alignItems: 'center',
            justifyContent: 'center',
        },
        scheduleToggleTrack: {
            width: 46,
            height: 26,
            borderRadius: 13,
            padding: 2,
            justifyContent: 'center',
        },
        scheduleToggleThumb: {
            width: 22,
            height: 22,
            borderRadius: 11,
            shadowColor: '#000',
            shadowOffset: { width: 0, height: 1 },
            shadowOpacity: 0.2,
            shadowRadius: 2,
            elevation: 2,
        },
        scheduleToggleThumbOn: {
            transform: [{ translateX: 20 }],
        },
        selectIcon: {
            marginRight: spacing.sm,
        },
        timeText: {
            fontSize: 28,
            fontWeight: '700',
            color: colors.text,
            letterSpacing: -1,
        },
        textDisabled: {
            color: colors.textDisabled,
        },
        subText: {
            fontSize: typography.bodySmall.fontSize,
            color: colors.textSecondary,
            marginTop: 2,
        },
        deleteAction: {
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: '#EF4444',
            borderRadius: borderRadius.lg,
            width: 76,
            marginBottom: spacing.sm,
            gap: 2,
        },
        deleteActionText: {
            fontSize: typography.caption.fontSize,
            fontWeight: '600',
            color: '#FFFFFF',
        },
    });
}
