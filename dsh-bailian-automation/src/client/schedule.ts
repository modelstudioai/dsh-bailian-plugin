export const frequencies = ['daily', 'weekly', 'monthly', 'interval', 'custom'] as const
export type Frequency = (typeof frequencies)[number]
export const weekdays = [1, 2, 3, 4, 5, 6, 0] as const
export const intervals = ['1', '2', '3', '4', '5', '6', '10', '12', '15', '20', '30']

export interface ScheduleDraft {
  frequency: Frequency
  time: string
  days: number[]
  monthDay: string
  interval: string
  cron: string
}

export function scheduleDraft(expression = '0 9 * * *'): ScheduleDraft {
  const [minute, hour, date, month, day, extra] = expression.trim().split(/\s+/)
  const simpleTime = !!minute && /^\d{1,2}$/.test(minute) && Number(minute) < 60
    && !!hour && /^\d{1,2}$/.test(hour) && Number(hour) < 24 && !extra
  const draft: ScheduleDraft = {
    frequency: 'custom', time: simpleTime ? `${hour!.padStart(2, '0')}:${minute!.padStart(2, '0')}` : '09:00',
    days: [1, 2, 3, 4, 5], monthDay: '1', interval: '5', cron: expression,
  }
  if (minute && !extra && hour === '*' && date === '*' && month === '*' && day === '*') {
    const interval = minute === '*' ? '1' : minute.startsWith('*/') ? minute.slice(2) : ''
    if (intervals.includes(interval)) return { ...draft, frequency: 'interval', interval }
  }
  if (!simpleTime || month !== '*') return draft
  if (date === '*' && day === '*') return { ...draft, frequency: 'daily' }
  if (date === '*' && day && /^[0-7](?:,[0-7])*$/.test(day)) {
    return { ...draft, frequency: 'weekly', days: [...new Set(day.split(',').map(value => Number(value) % 7))] }
  }
  if (day === '*' && date && /^(?:[1-9]|[12]\d|3[01])$/.test(date)) return { ...draft, frequency: 'monthly', monthDay: date }
  return draft
}

export function scheduleExpression(draft: ScheduleDraft): string {
  if (draft.frequency === 'custom') return draft.cron.trim()
  if (draft.frequency === 'interval') {
    if (!intervals.includes(draft.interval)) return ''
    return draft.interval === '1' ? '* * * * *' : `*/${draft.interval} * * * *`
  }
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(draft.time)) return ''
  const [hour, minute] = draft.time.split(':').map(Number)
  const clock = `${minute} ${hour}`
  if (draft.frequency === 'daily') return `${clock} * * *`
  if (draft.frequency === 'weekly') {
    return draft.days.length ? `${clock} * * ${weekdays.filter(day => draft.days.includes(day)).join(',')}` : ''
  }
  return /^(?:[1-9]|[12]\d|3[01])$/.test(draft.monthDay) ? `${clock} ${draft.monthDay} * *` : ''
}
