import type * as yargs from 'yargs'
import { getClarityUrl } from '../../getClarityUrl.ts'
import fs from 'fs-extra'
import getProject from '../../getProject.ts'
import * as build from './build.ts'
import * as pack from './pack.ts'
import * as clearSigningKey from './clear-signing-key.ts'
import shouldBuild from '../../shouldBuild.ts'
import { getSigningKey } from '../../getSigningKey.ts'
import chalk from 'chalk'
import { confirm } from '../../util/confirm.ts'
import dedent from 'dedent-js'
import open from 'open'
import { isInteractive } from '../../util/isInteractive.ts'
import type { Options } from './deploy.ts'
import z from 'zod'
import { inspect } from 'util'
import { isHostThisMachine } from '../../util/isHostThisMachine.ts'

const ErrorResponseSchema = z.object({
  error: z.string().optional(),
  code: z.string().optional(),
})

const NotFoundResponseSchema = z.object({
  code: z.literal('NOT_FOUND'),
  extensions: z
    .object({
      entity: z.string(),
      primaryKey: z.union([z.string(), z.number()]),
    })
    .optional(),
})

export async function handler({
  env,
  overwrite,
}: yargs.Arguments<Options>): Promise<void> {
  const { packageJson, distTarball } = await getProject()
  const clarityUrl = await getClarityUrl()
  if (
    env?.includes('development') &&
    !(await isHostThisMachine(new URL(clarityUrl).hostname)) &&
    !(await confirm(
      chalk`{yellow ⚠️  Development mode build was requested (via {bold --env development} or {bold CLARITY_PLUGIN_TOOLKIT_ENV=development} in {bold .env}) but you appear to be deploying to production or another machine!  Do you want to continue?}`,
      { initial: false, valueIfNotInteractive: false }
    ))
  ) {
    process.exit(1)
  }
  if (await shouldBuild({ env })) await build.handler({ env })

  await getSigningKey()

  await pack.handler()

  // eslint-disable-next-line no-console
  console.error(
    chalk`🚀 Deploying {bold ${packageJson.name}@${packageJson.version}} to {bold ${clarityUrl}}...`
  )

  const doUpload = async (
    options: { overwrite?: boolean } = {}
  ): Promise<void> => {
    const { overwrite } = options
    const url = new URL('/api/plugins/upload', clarityUrl)
    if (overwrite) url.searchParams.set('overwrite', 'true')

    const uploadResponse = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-tar',
        'Content-Encoding': 'gzip',
      },
      body: fs.createReadStream(distTarball),
      duplex: 'half',
    }).catch((error: unknown) => {
      if (
        error != null &&
        typeof error === 'object' &&
        'cause' in error &&
        error.cause instanceof Error
      ) {
        error = error.cause
      }
      // eslint-disable-next-line no-console
      console.error(
        chalk`{redBright ✘} {red Failed to upload to Clarity:}`,
        error instanceof AggregateError ?
          chalk.red(error.errors.map((error) => error.message).join('; '))
        : error instanceof Error ? chalk.red(error.message)
        : error
      )
      process.exit(1)
    })

    if (uploadResponse.ok) {
      // eslint-disable-next-line no-console
      console.error(
        chalk`{greenBright ✔ Deployed {bold ${packageJson.name}@${packageJson.version}}!}`
      )
    } else {
      if (
        uploadResponse.headers
          .get('content-type')
          ?.startsWith('application/json')
      ) {
        let body: unknown
        try {
          body = await uploadResponse.json()
        } catch (error) {
          // eslint-disable-next-line no-console
          console.error(
            chalk`{redBright ✘} {red Upload failed with status ${uploadResponse.status}, failed to parse JSON response body from Clarity: ${inspect(error)}}`
          )
          process.exit(1)
        }
        const notFound = NotFoundResponseSchema.safeParse(body)
        const parsed = ErrorResponseSchema.safeParse(body)
        if (
          notFound.success &&
          notFound.data.extensions?.entity === 'SignatureVerificationKey'
        ) {
          // eslint-disable-next-line no-console
          console.error(
            chalk`{redBright ✘} {red Upload failed: the signing key in this project was not found in Clarity.}`
          )
          if (
            await confirm('Do you want to delete it and create a new one?', {
              initial: true,
              valueIfNotInteractive: false,
            })
          ) {
            await clearSigningKey.handler()
            await getSigningKey()
            await pack.handler()
            await doUpload(options)
          } else {
            process.exit(1)
          }
          return
        } else if (
          parsed.success &&
          parsed.data.code === 'API_ERROR_ALREADY_EXISTS'
        ) {
          const overwrite = await confirm(
            chalk.yellow`⚠️  Plugin {bold ${packageJson.name}@${packageJson.version}} already exists.  Overwrite?`,
            { initial: false, valueIfNotInteractive: false }
          )
          if (overwrite) {
            await doUpload({ overwrite: true })
            return
          } else if (!isInteractive) {
            // eslint-disable-next-line no-console
            console.error(
              chalk`{redBright ✘} {red Plugin ${packageJson.name}@${packageJson.version} already exists}`
            )
          }
          process.exit(1)
        } else if (
          parsed.success &&
          parsed.data.error
            ?.toLowerCase()
            .includes('creating plugins is not enabled')
        ) {
          // eslint-disable-next-line no-console
          console.error(
            chalk`{redBright ✘} {red Upload failed: creating plugins is disabled in Clarity.}`
          )
          // eslint-disable-next-line no-console
          console.error(
            chalk.cyan(dedent`
              ℹ️  To enable creating plugins, set ${chalk.bold('ENABLE_CREATE_PLUGINS=1')}, preferrably via the ${chalk.bold('"ConfigValues"')} table.
              After you are done deploying, you should disable it again for maximum security.
            `)
          )
          process.exit(1)
        } else if (
          parsed.success &&
          parsed.data.error &&
          /missing.*PLUGINS_DIR/.test(parsed.data.error)
        ) {
          // eslint-disable-next-line no-console
          console.error(
            chalk`{redBright ✘} {red Upload failed: the {bold PLUGINS_DIR} environment variable is not set in Clarity.}`
          )
          // eslint-disable-next-line no-console
          console.error(
            chalk`ℹ️  {cyan You may need to deploy an update with {bold UseEFSPluginsDir: true}.}`
          )
          process.exit(1)
        }
        // eslint-disable-next-line no-console
        console.error(
          chalk`{redBright ✘} {red Upload failed with status ${uploadResponse.status}, error response from Clarity: ${inspect(body)}}`
        )
        process.exit(1)
      }
      // eslint-disable-next-line no-console
      console.error(
        chalk`{redBright ✘} {red Upload failed with status ${uploadResponse.status}}`
      )
      // eslint-disable-next-line no-console
      console.error(
        chalk.red(
          await uploadResponse
            .text()
            .catch(() => '(failed to get error response text)')
        )
      )
      process.exit(1)
    }

    if (
      isInteractive &&
      !parseInt(process.env.CLARITY_PLUGIN_TOOLKIT_NO_ACTIVATE_PROMPT || '0')
    ) {
      const activateUrl = new URL(
        `/superadmin/plugins/${encodeURIComponent(packageJson.name)}`,
        clarityUrl
      )

      // eslint-disable-next-line no-console
      console.error(dedent`

      You will need to activate this plugin version in Clarity (requires superadmin access).
      Press enter to open ${chalk.underline(activateUrl)} in your default browser.
      Then click on version ${chalk.bold(packageJson.version)} in the list that appears to open
      a dropdown menu, and click ${chalk.bold('Activate')} in the menu.

    `)

      if (await confirm(`Open ${activateUrl}?`, { initial: true })) {
        await open(activateUrl.toString(), { wait: false }).then((child) =>
          child.unref()
        )
      }
    }
  }
  await doUpload({ overwrite })
}
