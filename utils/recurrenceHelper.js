// =============================================================================
// 📅 RECURRENCE HELPER — Cálculo de Próxima Execução de Campanhas Recorrentes
// =============================================================================
// Suporta 4 modos:
//   - 'monthly_days'  : dias específicos de todos os meses (ex: [1, 10, 20])
//   - 'weekly_days'   : dias específicos da semana (0=Dom .. 6=Sáb)
//   - 'interval_days' : a cada N dias (ex: 15 dias)
//   - 'custom_dates'  : lista de datas YYYY-MM-DD personalizadas
// =============================================================================

const parseTimeParts = (timeStr = '09:00') => {
    const [h, m] = String(timeStr || '09:00').split(':').map(n => parseInt(n, 10));
    return {
        hour: Number.isFinite(h) ? Math.max(0, Math.min(23, h)) : 9,
        minute: Number.isFinite(m) ? Math.max(0, Math.min(59, m)) : 0
    };
};

// Converte uma data local (YYYY, MM 1..12, DD, HH, mm) no fuso especificado para Date UTC aproximado exato
const zonedDateToUtc = (year, month, day, hour, minute, timezone = 'America/Sao_Paulo') => {
    try {
        // Cria data UTC nominal e ajusta pelo offset real do fuso naquela data
        const nominalUtc = new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0));
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: timezone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        }).formatToParts(nominalUtc);
        const get = (t) => parseInt(parts.find(p => p.type === t)?.value || '0', 10);
        const tzH = get('hour') === 24 ? 0 : get('hour');
        const asTzUtc = Date.UTC(get('year'), get('month') - 1, get('day'), tzH, get('minute'), 0, 0);
        const offsetMs = asTzUtc - nominalUtc.getTime();
        return new Date(nominalUtc.getTime() - offsetMs);
    } catch {
        return new Date(Date.UTC(year, month - 1, day, hour + 3, minute, 0, 0));
    }
};

const getZonedParts = (date, timezone = 'America/Sao_Paulo') => {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        weekday: 'short',
        hour12: false
    }).formatToParts(date);
    const get = (t) => parts.find(p => p.type === t)?.value || '';
    const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return {
        year: parseInt(get('year'), 10),
        month: parseInt(get('month'), 10),
        day: parseInt(get('day'), 10),
        weekday: weekdayMap[get('weekday')] ?? date.getUTCDay()
    };
};

/**
 * Calcula o próximo `Date` (UTC) para disparo recorrente estritamente após `fromDate`.
 * Retorna `null` se desativado ou se não houver mais datas futuras.
 */
export const computeNextRunAt = (recurrenceConfig, fromDate = new Date()) => {
    if (!recurrenceConfig || recurrenceConfig.enabled !== true) return null;

    const mode = recurrenceConfig.mode || 'monthly_days';
    const timezone = recurrenceConfig.timezone || 'America/Sao_Paulo';
    const { hour, minute } = parseTimeParts(recurrenceConfig.time || '09:00');
    const minTs = fromDate.getTime() + 60 * 1000; // Pelo menos 1 min no futuro

    if (mode === 'interval_days') {
        const intervalDays = Math.max(1, Math.min(365, parseInt(recurrenceConfig.interval_days, 10) || 30));
        const base = new Date(fromDate.getTime() + intervalDays * 24 * 60 * 60 * 1000);
        const zp = getZonedParts(base, timezone);
        return zonedDateToUtc(zp.year, zp.month, zp.day, hour, minute, timezone);
    }

    if (mode === 'custom_dates') {
        const dates = Array.isArray(recurrenceConfig.custom_dates)
            ? recurrenceConfig.custom_dates
                .map(d => String(d || '').trim())
                .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))
                .sort()
            : [];
        for (const d of dates) {
            const [y, m, day] = d.split('-').map(n => parseInt(n, 10));
            const candidate = zonedDateToUtc(y, m, day, hour, minute, timezone);
            if (candidate.getTime() > minTs) return candidate;
        }
        return null;
    }

    if (mode === 'weekly_days') {
        const allowedDays = Array.isArray(recurrenceConfig.days_of_week) && recurrenceConfig.days_of_week.length > 0
            ? recurrenceConfig.days_of_week.map(Number)
            : [1]; // Segunda por padrão
        const zpNow = getZonedParts(fromDate, timezone);
        for (let offset = 0; offset <= 14; offset++) {
            const probe = new Date(Date.UTC(zpNow.year, zpNow.month - 1, zpNow.day + offset, 12, 0, 0));
            const zp = getZonedParts(probe, timezone);
            if (!allowedDays.includes(zp.weekday)) continue;
            const candidate = zonedDateToUtc(zp.year, zp.month, zp.day, hour, minute, timezone);
            if (candidate.getTime() > minTs) return candidate;
        }
        return null;
    }

    // Default: 'monthly_days' (ex: dias [1, 15] de todos os meses)
    const allowedMonthDays = Array.isArray(recurrenceConfig.days_of_month) && recurrenceConfig.days_of_month.length > 0
        ? Array.from(new Set(recurrenceConfig.days_of_month.map(n => Math.max(1, Math.min(31, parseInt(n, 10) || 1))))).sort((a, b) => a - b)
        : [1];

    const zpNow = getZonedParts(fromDate, timezone);
    for (let monthOffset = 0; monthOffset <= 12; monthOffset++) {
        const totalMonths = (zpNow.month - 1) + monthOffset;
        const targetYear = zpNow.year + Math.floor(totalMonths / 12);
        const targetMonth = (totalMonths % 12) + 1;
        const maxDayInMonth = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();

        for (const d of allowedMonthDays) {
            const clampedDay = Math.min(d, maxDayInMonth);
            const candidate = zonedDateToUtc(targetYear, targetMonth, clampedDay, hour, minute, timezone);
            if (candidate.getTime() > minTs) return candidate;
        }
    }

    return null;
};
