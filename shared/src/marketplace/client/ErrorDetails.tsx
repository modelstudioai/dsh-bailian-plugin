import type { UpstreamErrorDetails } from '../../upstream-error.ts'
import type { McpDirectoryKey } from './locales.ts'
import css from './McpDirectoryPage.module.css'

export function ErrorDetails({ t, error }: {
  t: (key: McpDirectoryKey, params?: Record<string, string | number>) => string
  error: UpstreamErrorDetails
}) {
  const { status, code, requestId, detail } = error
  return <>
    {detail && <p className={css.diagnosticDetail}>{detail}</p>}
    {(status !== undefined || code !== undefined || requestId !== undefined) && <p className={css.diagnostics}>
      {status !== undefined && <span>{t('httpStatus', { status })}</span>}
      {code !== undefined && <span>{t('errorCode', { code })}</span>}
      {requestId !== undefined && <span>{t('requestId', { id: requestId })}</span>}
    </p>}
  </>
}
