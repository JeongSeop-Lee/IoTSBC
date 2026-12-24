/* ═══════════════════════════════════════════
   스케줄 표시용 포맷터 (순수 함수 — RN 의존성 없음)
   ═══════════════════════════════════════════ */

/** 요일 이름 (0=일 ~ 6=토) */
export const DAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];

const pad2 = (n: number) => String(n).padStart(2, '0');

export function formatTime(hour: number, minute: number): string {
    return `${pad2(Math.min(23, Math.max(0, hour)))}:${pad2(Math.min(59, Math.max(0, minute)))}`;
}

export function formatDays(days: number[]): string {
    if (!days || days.length === 0) return '1회';
    const sorted = [...days].sort((a, b) => a - b);
    if (sorted.length === 7) return '매일';
    if (sorted.length === 5 && !sorted.includes(0) && !sorted.includes(6)) return '평일';
    if (sorted.length === 2 && sorted.includes(0) && sorted.includes(6)) return '주말';
    return sorted.map((d) => DAY_NAMES[d]).join(', ');
}

export function createScheduleId(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
