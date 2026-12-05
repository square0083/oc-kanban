// No build step: Orca strips the types and compiles the JSX when the panel loads.
import { atom, Badge, Button, Heading, plugin, read, Row, set, Stack, Text } from 'orca'

/** What the worker reported for the last attempt. */
const message = atom('')

async function openBoard(): Promise<void> {
  set(message, 'Launching…')
  try {
    const answer = await plugin.request('board.open')
    set(message, answer.message)
  } catch (error) {
    set(
      message,
      `Could not reach the worker: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

export default function Panel() {
  const status = read(message)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Orca Board</Heading>
        <Badge tone="accent">optional</Badge>
      </Row>
      <Text muted size="xs">
        Runs `orca-board open` in a terminal of the focused workspace. The board itself is a local
        server; the MCP server is registered by this plugin separately.
      </Text>
      <Row gap="xs">
        <Button
          onPress={() => {
            void openBoard()
          }}
        >
          Open board
        </Button>
      </Row>
      {status ? <Text size="xs">{status}</Text> : null}
    </Stack>
  )
}
