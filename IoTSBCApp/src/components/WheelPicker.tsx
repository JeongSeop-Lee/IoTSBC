import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import {
    Animated,
    NativeScrollEvent,
    NativeSyntheticEvent,
    StyleSheet,
    View,
} from 'react-native';
import { useThemeColors } from '../hooks/useTheme';
import { ThemeColors } from '../styles/theme';

interface WheelPickerProps {
    data: string[];
    selectedIndex: number;
    /**
     * index: data 배열 안에서의 순환된(mod) 인덱스 — 화면에 보이는 값 그대로.
     * rawIndex: 이 휠 내부에서 도는, 감기지 않은(un-wrapped) 절대 인덱스. loop 휠을
     * 몇 바퀴 돌았는지까지 그대로 담고 있어서, 상위에서 "몇 바퀴/몇 칸 이동했는지"를
     * 정확히 알아야 할 때(예: 시침이 12시간을 넘어갈 때마다 오전/오후를 뒤집는 것)
     * 이 값끼리 뺀 차이(delta)를 쓰면 된다 — index만으로는 한 바퀴를 다 돌았는지,
     * 아니면 반대 방향으로 살짝 움직였다가 돌아왔는지 구분이 안 된다.
     */
    onChange: (index: number, rawIndex: number) => void;
    /** true면 배열 끝에서 끊기지 않고 계속 회전한다 (예: 1~12시가 12→1로 이어지는 시침) */
    loop?: boolean;
    /** 이 휠이 움직이기 시작/완전히 멈춤(드래그+관성 포함) -- 항상 짝으로 한 번씩 호출된다 */
    onInteractionStart?: () => void;
    onInteractionEnd?: () => void;
    /**
     * 마운트 시 실제로 자리잡은 초기 rawIndex를 딱 한 번 알려준다. 델타 기반으로
     * 값을 추적하는 상위 컴포넌트(예: 시침 휠)가, 사용자가 처음 실제로 스크롤하기
     * 전에 기준점(baseline)을 정확히 알 수 있게 하기 위함이다 — 이게 없으면 상위는
     * '처음 들어온 onChange 호출'을 기준점 확정용으로만 쓰고 그 델타 자체를 버려야
     * 했는데, 그 첫 onChange는 이미 실제로 한 칸 이상 움직인 뒤에야 오므로(변화가
     * 없으면 애초에 onChange가 안 불림) 그 델타를 버리면 정확히 그만큼 값이 어긋난다.
     */
    onMount?: (rawIndex: number) => void;
    width?: number;
}

// 상위(ScheduleEditor)에서 시/분/오전오후 휠을 한 줄로 나란히 두고 그 위에 선택
// 영역을 "짤린 네모 여러 개"가 아니라 하나로 이어진 직사각형 한 줄로 그리려면,
// 그 하이라이트의 높이가 여기 항목 높이와 정확히 같아야 해서 값을 그대로 내보낸다.
export const ITEM_HEIGHT = 40;
const VISIBLE_ITEMS = 5;
const VISIBLE_HALF = Math.floor(VISIBLE_ITEMS / 2);
const WHEEL_HEIGHT = ITEM_HEIGHT * VISIBLE_ITEMS;
const PADDING = ITEM_HEIGHT * VISIBLE_HALF;

/**
 * loop 모드에서 "끝없이 도는 것처럼" 보이게 하기 위한 가상 항목 총개수.
 *
 * 실제 삼성/아이폰 알람 앱의 시간 피커는 항목 수라는 개념 자체가 없는 전용 네이티브
 * 위젯(iOS의 UIPickerView 계열, 안드로이드의 NumberPicker 계열)이다 — 화면에 보이는
 * 몇 개짜리 뷰만 만들어두고 스크롤하는 동안 그 뷰들의 내용(숫자)만 바꿔치기하며,
 * 위치 자체를 그때그때 나머지 연산(mod)으로 감아버려서 애초에 "끝"이 없다. 다만 이건
 * 손가락 움직임부터 직접 받아 자체 스크롤/관성 물리를 구현한 전용 위젯이라 가능한
 * 방식이고, RN의 ScrollView/FlatList처럼 "content가 이만큼 있고 지금 몇 px
 * 스크롤했다"는 좌표계 위에서 동작하는 범용 스크롤 컴포넌트로는 항목 수 개념을
 * 완전히 없앨 수 없다.
 *
 * 그래서 실제로 12개/60개만 남겨두고 정착할 때마다 화면 밖에서 몰래 가운데로
 * 되돌리는 방식도 시도해봤는데(반복을 5바퀴로 줄이고, 매 정착마다 되돌리기), 그
 * 되돌리기가 네이티브 스크롤 마무리 처리와 타이밍이 겹치면 가끔 씹혀서 실제 기기에서
 * 여전히 끝에 닿는 게 확인됐다. "매번 100% 성공해야만 하는" 되돌리기에 의존하는
 * 구조라 근본적으로 불안정했다.
 *
 * 그래서 다시 이 방식(가상 항목 수를 아주 크게)으로 돌아왔다. Animated.FlatList는
 * 가상화(화면에 보이는 몇 개 + 여분만 실제로 마운트)라 "항목 총개수"는 렌더 비용과
 * 무관해서 이 값을 몇 만 개로 잡아도 된다 — 실제로 화면에 그려지는 View 개수는
 * 여전히 5~10개 뿐이다. 대신 되돌리기(아래 recenterIfNeeded)에 실패해도 괜찮도록,
 * 그걸 "매번 꼭 성공해야 하는 핵심 로직"이 아니라 "혹시 몰라서 넣어두는 안전망"으로
 * 격하시켰다 — 진짜 가장자리 근처에서만 가끔 시도하고, 이번에 실패해도 다음 정착
 * 때 다시 시도할 여유가 수백 칸씩 남아있다.
 */
const LOOP_VIRTUAL_ITEMS = 20000;

// 외부(다른 휠)의 값 변화로 이 휠이 자리를 다시 맞춰야 할 때 쓰는 디바운스 시간.
// 관성 스크롤 중 순간적으로 튀는 값(overshoot)은 보통 onScroll 스로틀 간격(16ms)
// 한두 틱 안에 스스로 정정되므로, 그보다 충분히 여유 있으면서도 손을 뗀 뒤
// 체감 지연은 거의 없는 값으로 잡았다. (아래 WheelPicker의 외부 동기화 effect 참고)
const EXTERNAL_SYNC_DEBOUNCE_MS = 80;

const mod = (n: number, m: number) => ((n % m) + m) % m;

/**
 * iOS 타임피커 스타일 세로 드래그 휠.
 *
 * 네이티브 스크롤의 관성/스냅(snapToInterval)을 그대로 사용해야 진짜 자연스럽다 —
 * 직접 만든 JS 물리 엔진은 아무리 다듬어도 네이티브 스크롤만큼 매끄럽지 않다.
 * 이 휠(가상화 리스트)은 같은 방향(세로) ScrollView 안에 넣지 않는다 -- 중첩하면
 * RN이 가상화가 깨질 수 있다고 경고하고, 빠르게 던지는 제스처를 상위가 가로챌 수
 * 있다. ScheduleEditor도 휠을 ScrollView 밖 고정 영역에 둔다.
 */
function WheelPicker({
    data,
    selectedIndex,
    onChange,
    loop = false,
    onInteractionStart,
    onInteractionEnd,
    onMount,
    width = 64,
}: WheelPickerProps) {
    const colors = useThemeColors();
    const styles = useMemo(() => createStyles(colors), [colors]);

    const scrollY = useRef(new Animated.Value(0)).current;
    const listRef = useRef<any>(null);

    const totalItems = loop ? LOOP_VIRTUAL_ITEMS : data.length;
    // loop 휠은 가상 범위의 "가운데 사이클"에서 시작해 양쪽으로 최대한 여유를 둔다.
    const centerCycle = loop ? Math.floor(Math.floor(totalItems / data.length) / 2) : 0;
    const initialRawIndex = loop ? centerCycle * data.length + selectedIndex : selectedIndex;

    const rawIndexRef = useRef(initialRawIndex);
    const lastReportedRawRef = useRef(initialRawIndex);
    // 이 휠 자신이 드래그/관성 중인 동안(isInteracting())에는 아래 "외부 selectedIndex 동기화"
    // effect를 건너뛴다. 빠르게 던지면 handleScroll이 16ms마다 onChange를 연달아
    // 호출해 상위 setState가 여러 번 큐잉되는데, 그 각각의 리렌더가 만든 effect가
    // "지금 값"이 아니라 "그 순간 스냅샷"의 selectedIndex를 들고 나중에(다음 프레임
    // 이후) 실행되면, 그 사이 rawIndexRef는 이미 더 앞으로 가 있어 서로 어긋나
    // 보인다. 그러면 이 wheel이 이미 최신 위치로 다 던져졌는데도 effect가 "외부에서
    // 바뀐 값"으로 착각해 scrollToOffset으로 옛 위치로 되돌리고, 그 되돌리기가 다시
    // onChange를 유발해 또 되돌리는 식으로 튕기는 문제가 있었다. 인터랙션이 끝난
    // 뒤(관성까지 완전히 멈춘 뒤)에는 selectedIndex가 이미 이 휠의 마지막 커밋과
    // 일치하므로 안전하게 건너뛸 수 있고, 진짜 외부 변경(예: 시침이 12를 넘어가
    // 오전/오후 휠이 자동 전환되는 경우)은 그 휠이 유휴 상태이므로 그대로 반영된다.
    //
    // 예전에는 시작 이벤트(드래그/관성 시작)마다 +1, 끝 이벤트마다 -1 하는 카운터로
    // 관리했는데, 안드로이드는 관성으로 도는 중에 다시 터치하면 관성 감시 루프를
    // 지워버려 onMomentumScrollEnd를 아예 보내지 않는다(RN ReactScrollView의
    // ACTION_DOWN → cancelPostTouchScrolling). 그래서 빠르게 여러 번 튕기면 카운터가
    // 0으로 안 돌아와, 이 휠이 계속 "움직이는 중"으로 남는 문제가 있었다.
    // 지금은 "드래그 중"과 "관성(또는 스냅 보정) 중"을 각각 참/거짓으로 기억하고,
    // 새 드래그가 시작되면 이전 관성은 끝난 것으로 처리한다. 이벤트가 몇 번 빠지든
    // 마지막 상태만 맞으면 되므로 어긋남이 누적되지 않는다.
    const draggingRef = useRef(false);
    const momentumRef = useRef(false);
    const isInteracting = () => draggingRef.current || momentumRef.current;
    // 상위에 마지막으로 알린 상태 -- 상위에는 "움직이기 시작/완전히 멈춤" 전환 시점에만
    // 한 번씩 알린다(onInteractionStart/End가 항상 짝으로 호출됨).
    const notifiedActiveRef = useRef(false);
    // handleMomentumEnd가 스냅 보정을 위해 자기 자신이 건 애니메이션 스크롤이
    // 다시 onMomentumScrollEnd를 발생시켰을 때, 그걸 "또 어긋났다"고 오인해서
    // 또 보정을 거는 무한 루프에 빠지지 않도록 구분하는 플래그.
    const isCorrectingRef = useRef(false);

    // FlatList는 가상화 리스트라 화면에 보이는(+여분) 몇 개 항목만 renderItem을
    // 호출하므로, 예전처럼 전체 배열에 대해 보간(interpolation)을 미리 다 계산해둘
    // 필요가 없다 — 각 항목이 화면에 들어올 때 그 항목의 절대 인덱스로 그때그때
    // 계산한다.
    const renderItem = useCallback(
        ({ index }: { item: number; index: number }) => {
            const inputRange = [
                (index - 2) * ITEM_HEIGHT,
                (index - 1) * ITEM_HEIGHT,
                index * ITEM_HEIGHT,
                (index + 1) * ITEM_HEIGHT,
                (index + 2) * ITEM_HEIGHT,
            ];
            const opacity = scrollY.interpolate({
                inputRange,
                outputRange: [0.25, 0.5, 1, 0.5, 0.25],
                extrapolate: 'clamp',
            });
            const scale = scrollY.interpolate({
                inputRange,
                outputRange: [0.8, 0.9, 1, 0.9, 0.8],
                extrapolate: 'clamp',
            });
            const label = data[mod(index, data.length)];
            return (
                <View style={styles.item}>
                    <Animated.Text style={[styles.itemText, { opacity, transform: [{ scale }] }]}>
                        {label}
                    </Animated.Text>
                </View>
            );
        },
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [data],
    );

    const itemIndices = useMemo(() => Array.from({ length: totalItems }, (_, i) => i), [totalItems]);

    const getItemLayout = useCallback(
        (_: unknown, index: number) => ({ length: ITEM_HEIGHT, offset: PADDING + index * ITEM_HEIGHT, index }),
        [],
    );
    const keyExtractor = useCallback((item: number) => String(item), []);

    // 최초 마운트 시 (loop 모드는 가상 범위의 가운데 부근으로) 스크롤 위치를 맞춘다.
    // initialScrollIndex도 같이 줘서, 이 effect가 실행되기 전 첫 프레임에 엉뚱한
    // 인덱스(0번 근처) 항목이 잠깐 보였다 점프하는 플래시를 막는다.
    useEffect(() => {
        // scrollToOffset(animated:false)이 실제로 onScroll 네이티브 이벤트를 다시
        // 발생시켜 scrollY(Animated.Value)를 갱신해줄지는 플랫폼/RN 버전마다 보장이
        // 안 된다 — 그래서 opacity/scale 계산에 쓰이는 scrollY를 여기서 명시적으로
        // 초기 위치로 맞춰준다. 이게 없으면 scrollY가 마운트 시 기본값 0에 머물러,
        // 실제 선택된 항목이 몇 번째든 상관없이 항상 index 0 항목이 (오전/오후 휠이면
        // '오전') 진하게/크게 보이는 시각적 버그가 생긴다 — 실제 선택값과 하이라이트
        // 박스 위치는 맞는데 텍스트 굵기(스케일/불투명도)만 어긋나는 형태로 나타난다.
        scrollY.setValue(initialRawIndex * ITEM_HEIGHT);
        listRef.current?.scrollToOffset({ offset: initialRawIndex * ITEM_HEIGHT, animated: false });
        onMount?.(initialRawIndex);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const commitRawIndex = (rounded: number) => {
        rawIndexRef.current = rounded;
        if (rounded === lastReportedRawRef.current) return;
        lastReportedRawRef.current = rounded;
        onChange(mod(rounded, data.length), rounded);
    };

    const handleScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
        commitRawIndex(Math.round(e.nativeEvent.contentOffset.y / ITEM_HEIGHT));
    };

    // 드래그/관성 상태가 바뀔 때마다 호출. "움직이는 중" 여부가 실제로 바뀐 순간에만
    // 상위에 한 번 알린다.
    const syncInteraction = () => {
        const active = isInteracting();
        if (active === notifiedActiveRef.current) return;
        notifiedActiveRef.current = active;
        if (active) onInteractionStart?.();
        else onInteractionEnd?.();
    };

    const handleBeginDrag = () => {
        draggingRef.current = true;
        // 손가락이 닿으면 진행 중이던 관성/스냅 보정은 네이티브에서 이미 멈춘 상태다.
        // 안드로이드는 이때 onMomentumScrollEnd를 보내지 않으므로 여기서 끝난 것으로 처리한다.
        momentumRef.current = false;
        isCorrectingRef.current = false;
        syncInteraction();
    };
    const handleEndDrag = () => {
        draggingRef.current = false;
        syncInteraction();
    };
    const handleMomentumBegin = () => {
        momentumRef.current = true;
        syncInteraction();
    };

    // 컴포넌트가 움직이는 도중에 사라지면(화면 이동 등) 상위가 "움직이는 중"으로
    // 남지 않도록 마지막으로 정리해 알린다.
    useEffect(() => () => {
        if (notifiedActiveRef.current) {
            notifiedActiveRef.current = false;
            onInteractionEnd?.();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    /**
     * LOOP_VIRTUAL_ITEMS(2만 개)는 현실적인 사용으로는 절대 못 닿을 만큼 넉넉하지만,
     * "절대"는 아니다 — 이론적으로 한쪽으로만 계속 스크롤하면 언젠가는 진짜 끝에
     * 닿는다. 그 최후의 안전장치로, 진짜 가장자리에 아주 가까워졌을 때만(양쪽 끝에서
     * 각각 몇백 칸 이내) 화면에 안 보이게(같은 값을 가리키는 다른 사이클로) 가운데로
     * 되돌린다. 이걸 "매번 꼭 성공해야 하는 핵심 로직"으로 쓰지 않는 게 핵심이다 —
     * 어쩌다 타이밍이 안 맞아 한 번 씹혀도, 다음 정착 때 다시 시도할 여유가 수백 칸씩
     * 남아있어서 사실상 문제가 되지 않는다.
     */
    const LOOP_RECENTER_MARGIN = 500;
    const recenterIfNeeded = () => {
        if (!loop) return;
        if (isInteracting()) return;
        const raw = rawIndexRef.current;
        if (raw > LOOP_RECENTER_MARGIN && raw < totalItems - 1 - LOOP_RECENTER_MARGIN) return;
        const target = centerCycle * data.length + mod(raw, data.length);
        if (target === raw) return;
        rawIndexRef.current = target;
        lastReportedRawRef.current = target;
        scrollY.setValue(target * ITEM_HEIGHT);
        listRef.current?.scrollToOffset({ offset: target * ITEM_HEIGHT, animated: false });
    };

    /**
     * 관성이 다 멈췄을 때 최종 위치를 커밋한다.
     * 정렬은 기본적으로 아래 <Animated.FlatList>의 네이티브 snapToInterval이
     * 전담한다 — iOS의 네이티브 페이징과 달리 Android의 snapToInterval은 정확히
     * 픽셀 경계에 착지한다는 보장이 약해서(특히 빠르게 던졌을 때), 하이라이트
     * 박스 안의 항목이 다음 줄과 겹쳐 보이는 식으로 어긋나는 경우가 있다(iOS에서는
     * 재현 안 됨).
     *
     * animated: false(즉시 이동)로 보정하면 값은 정확해지지만, 관성이 부드럽게
     * 줄어들다가 끝에서 뚝 끊기듯 튀는 느낌이 나서 부자연스럽다. 그래서
     * animated: true로 부드럽게 보정하되, 그 보정 애니메이션 자체가 다시
     * onMomentumScrollEnd를 발생시켜 또 보정을 거는 무한 루프(예전에 이 방식으로
     * 위아래 튕김이 발산했던 문제)에 빠지지 않도록 isCorrectingRef로 "이건 내가
     * 건 보정이었다"를 표시해두고, 그 재진입은 다시 보정하지 않고 그냥 종료한다.
     */
    const handleMomentumEnd = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
        momentumRef.current = false;
        if (isCorrectingRef.current) {
            isCorrectingRef.current = false;
            syncInteraction();
            return;
        }
        // 손가락이 이미 다시 잡고 있는 상태에서 늦게 도착한 관성 끝 이벤트면, 여기서
        // 커밋/보정하지 않는다(사용자가 끄는 중에 보정 스크롤이 끼어들지 않게).
        // 위치는 이번 드래그가 끝난 뒤의 정착 때 맞춘다.
        if (draggingRef.current) {
            syncInteraction();
            return;
        }

        const offsetY = e.nativeEvent.contentOffset.y;
        const rounded = Math.round(offsetY / ITEM_HEIGHT);
        commitRawIndex(rounded);
        syncInteraction();

        const targetOffset = rounded * ITEM_HEIGHT;
        if (Math.abs(offsetY - targetOffset) > 0.5) {
            isCorrectingRef.current = true;
            listRef.current?.scrollToOffset({ offset: targetOffset, animated: true });
        } else {
            recenterIfNeeded();
        }
    };

    // 외부에서 selectedIndex 가 바뀌면(예: 시침이 12를 넘어가 오전/오후가 자동 전환) 스냅.
    // 단, 이 휠이 지금 드래그/관성 중이면(isInteracting()) 건너뛴다 —
    // 위 draggingRef/momentumRef 선언부 주석 참고.
    //
    // 시침을 빠르게 돌리면 네이티브 snapToInterval 관성 도중 순간적으로 실제 정착
    // 위치를 넘어선 값이 리포트됐다가 바로 다음 틱에 정정되는 경우가 있다(overshoot).
    // 이게 12시/24시 경계를 걸치면 이 selectedIndex(오전/오후)가 아주 짧은 시간
    // 동안 여러 번 바뀐다. 매번 즉시 반응해서 애니메이션을 걸면(심지어 애니메이션
    // 없이 즉시 스냅해도) 그 노이즈가 그대로 화면에 드러난다 — 예전엔 '오후로 갔다가
    // 다시 오전으로' 튀는 애니메이션이 보였고, 매 변화를 무조건 애니메이션 없이
    // 처리하도록 바꿨더니 이번엔 진짜 전환(시침이 실제로 12시를 넘겼을 때)까지도
    // 뚝뚝 끊기게 즉시 바뀌어버렸다(마운트 시점부터 이미 드래그 중이라
    // 드래그 중 판정과 렌더 타이밍이 맞물려 항상 '아직 드래그 중'
    // 취급됐기 때문).
    //
    // 그래서 실제 시간(setTimeout)으로 디바운스한다: selectedIndex가 바뀔 때마다
    // 예약된 스냅을 취소하고 다시 예약하고, 짧은 시간 동안 더 이상 안 바뀌어야만
    // (= 진짜로 정착했을 때만) 실제로 스냅 애니메이션을 한 번 실행한다. 이러면
    // 렌더/이벤트 순서가 어떻든 상관없이(오직 실제 경과 시간만 보므로) 관성 도중
    // 잠깐 스쳐가는 값들은 화면에 아예 안 보이고, 진짜 정착값만 부드럽게 보인다.
    useEffect(() => {
        if (isInteracting()) return;
        if (selectedIndex === mod(lastReportedRawRef.current, data.length)) return;

        const timer = setTimeout(() => {
            // 타이머가 대기하는 동안 사용자가 이 휠을 직접 만지기 시작했을 수도
            // 있으니 실행 시점에 한 번 더 확인한다.
            if (isInteracting()) return;
            if (selectedIndex === mod(lastReportedRawRef.current, data.length)) return;

            // loop=false 인 휠(오전/오후)은 논리 인덱스마다 절대 위치가 하나뿐이므로
            // 그대로 이동. loop=true 인 휠은 현재 위치(rawIndexRef)에서 가장 가까운
            // 반복 구간으로 스냅한다.
            let target = selectedIndex;
            if (loop) {
                const base = rawIndexRef.current;
                target = selectedIndex + Math.round((base - selectedIndex) / data.length) * data.length;
            }

            lastReportedRawRef.current = target;
            rawIndexRef.current = target;
            listRef.current?.scrollToOffset({ offset: target * ITEM_HEIGHT, animated: true });
        }, EXTERNAL_SYNC_DEBOUNCE_MS);

        return () => clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedIndex]);

    return (
        <View style={[styles.wrapper, { width }]}>
            <Animated.FlatList
                ref={listRef}
                data={itemIndices}
                keyExtractor={keyExtractor}
                renderItem={renderItem}
                getItemLayout={getItemLayout}
                initialScrollIndex={Math.max(0, initialRawIndex - VISIBLE_HALF)}
                initialNumToRender={VISIBLE_ITEMS + 4}
                showsVerticalScrollIndicator={false}
                snapToInterval={ITEM_HEIGHT}
                decelerationRate="normal"
                contentContainerStyle={{ paddingVertical: PADDING }}
                onScroll={Animated.event(
                    [{ nativeEvent: { contentOffset: { y: scrollY } } }],
                    { useNativeDriver: true, listener: handleScroll },
                )}
                scrollEventThrottle={16}
                onScrollBeginDrag={handleBeginDrag}
                onScrollEndDrag={handleEndDrag}
                onMomentumScrollBegin={handleMomentumBegin}
                onMomentumScrollEnd={handleMomentumEnd}
            />
        </View>
    );
}

// selectedIndex가 실제로 다를 때만 다시 그린다 — 형제 휠(예: 분침)이 값을 바꿔도
// data/onChange 등이 참조적으로 안정적이면(ScheduleEditor에서 useCallback으로 고정)
// 이 휠은 리렌더를 건너뛴다.
export default React.memo(WheelPicker);

function createStyles(colors: ThemeColors) {
    return StyleSheet.create({
        wrapper: {
            height: WHEEL_HEIGHT,
            overflow: 'hidden',
        },
        item: {
            height: ITEM_HEIGHT,
            alignItems: 'center',
            justifyContent: 'center',
        },
        itemText: {
            fontSize: 26,
            fontWeight: '600',
            color: colors.text,
        },
    });
}
