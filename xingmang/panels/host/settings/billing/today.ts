import { useEffect, useState } from 'react'
import { toLocalDay, type Day } from '../../../pages/settings/records/calendar'

function readToday(): Day {
  return toLocalDay(new Date().toISOString())
}

/** 开着过了零点，“今天”跟着换。 */
export function useToday(): Day {
  const [today, setToday] = useState(readToday)
  useEffect(() => {
    const timer = setInterval(() => setToday(readToday()), 60_000)
    return () => clearInterval(timer)
  }, [])
  return today
}
