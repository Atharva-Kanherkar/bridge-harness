// The oldest thing waiting on the person, above the composer, with its
// answers. One tap answers once: the buttons stay off until the Mac replies.

import {
  humanizeApprovalReason,
  questionFields,
  type ApprovalDecision,
  type ConversationItem,
  type QuestionAction,
  type QuestionField
} from '@bridge/shared'
import { CircleCheck, Circle, Square, SquareCheck } from 'lucide-react-native'
import { useMemo, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, TextInput, useWindowDimensions, View } from 'react-native'
import { AppText } from '../components/AppText'
import { Button } from '../components/Button'
import { failureText } from '../components/failure'
import { t } from '../i18n'
import { answered } from '../platform/haptics'
import { CodeBlock } from '../session/native-chat/MarkdownText'
import { radius, space, type, useTheme } from '../theme'
import { actionsFor, type Action } from './approval-actions'
import { pick, readyToSend, startAnswers, toSend, typeOther, typeText, type Answers } from './question-answers'

export type Answering = {
  onApproval: (eventId: number, decision: ApprovalDecision, optionId?: string) => Promise<void>
  onQuestion: (eventId: number, action: QuestionAction, answers: Record<string, string[]>) => Promise<void>
}

export function AskPanel(props: { asks: readonly ConversationItem[]; online: boolean } & Answering) {
  const { colors } = useTheme()
  const { height } = useWindowDimensions()
  // Answered here, and not yet heard back from the Mac's transcript.
  const [done, setDone] = useState<ReadonlySet<number>>(new Set())
  // Once the Mac's transcript shows an answer settled, forget it here: should
  // the same ask be open again (a Mac that restarted), it is shown again.
  const waiting = new Set(props.asks.map((ask) => ask.eventId))
  if ([...done].some((eventId) => !waiting.has(eventId))) {
    // React's way to adjust state from props: during render, before any child.
    setDone(new Set([...done].filter((eventId) => waiting.has(eventId))))
  }
  const open = props.asks.filter((ask) => !done.has(ask.eventId))
  const ask = open[0]
  if (!ask) {
    return null
  }
  const settle = (): void => {
    answered()
    setDone((held) => new Set(held).add(ask.eventId))
  }
  return (
    <View
      accessibilityLabel={t('ask.region', 'Waiting for your answer')}
      style={[styles.panel, { backgroundColor: colors.card, borderColor: colors.border, maxHeight: Math.round(height * 0.5) }]}
    >
      {ask.type === 'question' ? (
        <Question key={ask.eventId} item={ask} count={open.length} online={props.online} onAnswer={props.onQuestion} onSettled={settle} />
      ) : (
        <Approval key={ask.eventId} item={ask} count={open.length} online={props.online} onAnswer={props.onApproval} onSettled={settle} />
      )}
    </View>
  )
}

function Title(props: { text: string; count: number }) {
  return (
    <View style={styles.title}>
      <AppText variant="label" style={styles.flex}>
        {props.text}
      </AppText>
      {props.count > 1 ? (
        <AppText variant="caption" tone="muted">
          {t('ask.more', '{{count}} waiting', { count: props.count })}
        </AppText>
      ) : null}
    </View>
  )
}

function Problem(props: { text: string | null }) {
  return props.text ? (
    <View accessibilityRole="alert">
      <AppText variant="caption" tone="destructive">
        {props.text}
      </AppText>
    </View>
  ) : null
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function Approval(props: {
  item: ConversationItem
  count: number
  online: boolean
  onAnswer: Answering['onApproval']
  onSettled: () => void
}) {
  const { item } = props
  const [busy, setBusy] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const actions = actionsFor(item)
  const reason = textOf(item.data['reason'])
  const human = item.type === 'approval' && reason ? humanizeApprovalReason(reason) : null
  const command = textOf(item.data['command'])
  const detail = human?.detail ?? (item.text.trim() === command ? '' : item.text.trim())
  const objective = textOf(item.data['objective'])
  const paths = Array.isArray(item.data['requestedOwnedPaths']) ? item.data['requestedOwnedPaths'].map(String) : []
  const unscoped = item.data['approvalType'] === 'delegation_path_scope' && paths.length === 0

  const answer = async (action: Action): Promise<void> => {
    setBusy(action.key)
    setProblem(null)
    try {
      await props.onAnswer(item.eventId, action.decision, action.optionId)
      props.onSettled()
    } catch (error) {
      setProblem(failureText(error, t('ask.failed', 'Your answer did not reach the agent. Try again.')))
      setBusy(null)
    }
  }

  return (
    <>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.body}>
        <Title text={human?.title ?? (item.title || t('ask.permission', 'Permission needed'))} count={props.count} />
        {detail ? (
          <AppText variant="caption" tone="muted">
            {detail}
          </AppText>
        ) : null}
        {objective ? <AppText variant="caption">{objective}</AppText> : null}
        {command ? <CodeBlock text={command} /> : null}
        {paths.length > 0 ? <CodeBlock text={paths.join('\n')} /> : null}
        {unscoped ? (
          <AppText variant="caption" tone="warning">
            {t('ask.unscoped', 'The worker named no paths, so this allows writes with no path limit.')}
          </AppText>
        ) : null}
      </ScrollView>
      <View style={styles.footer}>
        <Problem text={problem} />
        {actions.length === 0 ? (
          <AppText variant="caption" tone="muted">
            {t('ask.noAction', 'This can only be answered on your Mac.')}
          </AppText>
        ) : null}
        {actions.map((action) => (
          <Button
            key={action.key}
            label={action.label}
            variant={action.decision === 'accept' ? 'primary' : 'secondary'}
            busy={busy === action.key}
            disabled={busy !== null || !props.online}
            onPress={() => void answer(action)}
          />
        ))}
      </View>
    </>
  )
}

function Question(props: {
  item: ConversationItem
  count: number
  online: boolean
  onAnswer: Answering['onQuestion']
  onSettled: () => void
}) {
  const { item } = props
  const fields = useMemo(() => questionFields(item.data), [item.data])
  const [answers, setAnswers] = useState<Answers>(() => startAnswers(fields))
  const [busy, setBusy] = useState<QuestionAction | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const intro = fields.length > 0 ? textOf(item.data['message']) : item.text.trim()

  const act = async (action: QuestionAction): Promise<void> => {
    setBusy(action)
    setProblem(null)
    try {
      await props.onAnswer(item.eventId, action, action === 'answer' ? toSend(fields, answers) : {})
      props.onSettled()
    } catch (error) {
      setProblem(failureText(error, t('ask.failed', 'Your answer did not reach the agent. Try again.')))
      setBusy(null)
    }
  }

  return (
    <>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        <Title
          text={
            fields.length > 1
              ? t('ask.questions', '{{count}} questions', { count: fields.length })
              : (fields[0]?.header ?? (item.title || t('ask.question', 'Question')))
          }
          count={props.count}
        />
        {intro ? (
          <AppText variant="caption" tone="muted">
            {intro}
          </AppText>
        ) : null}
        {fields.map((field) => (
          <Field key={field.id} field={field} answers={answers} disabled={busy !== null} onChange={setAnswers} />
        ))}
        {fields.length === 0 ? (
          <AppText variant="caption" tone="muted">
            {t('ask.unknownShape', 'Skip this, then reply in the chat.')}
          </AppText>
        ) : null}
      </ScrollView>
      <View style={styles.footer}>
        <Problem text={problem} />
        <View style={styles.pair}>
          <View style={styles.flex}>
            <Button
              variant="secondary"
              label={t('ask.skip', 'Skip')}
              busy={busy === 'decline'}
              disabled={busy !== null || !props.online}
              onPress={() => void act('decline')}
            />
          </View>
          <View style={styles.flex}>
            <Button
              label={t('ask.send', 'Send answer')}
              busy={busy === 'answer'}
              disabled={busy !== null || !props.online || !readyToSend(fields, answers)}
              onPress={() => void act('answer')}
            />
          </View>
        </View>
      </View>
    </>
  )
}

function Field(props: { field: QuestionField; answers: Answers; disabled: boolean; onChange: (next: Answers) => void }) {
  const { field, answers } = props
  const picked = answers.picked[field.id] ?? []
  const lists = field.kind === 'choice' || field.kind === 'boolean'
  return (
    <View style={styles.field}>
      <AppText>{field.prompt}</AppText>
      {field.hint ? (
        <AppText variant="caption" tone="muted">
          {field.hint}
        </AppText>
      ) : null}
      {lists
        ? field.options.map((option) => (
            <Option
              key={option.value}
              label={option.label}
              {...(option.description ? { description: option.description } : {})}
              on={picked.includes(option.value)}
              multiple={field.multiple}
              disabled={props.disabled}
              onPress={() => props.onChange(pick(answers, field, option.value))}
            />
          ))
        : null}
      {lists && !field.allowOther ? null : (
        <AnswerInput
          value={lists ? (answers.other[field.id] ?? '') : (picked[0] ?? '')}
          label={lists ? t('ask.other', 'Something else') : field.prompt}
          placeholder={lists ? t('ask.other', 'Something else') : t('ask.answer', 'Your answer')}
          secret={field.secret}
          numeric={field.kind === 'number'}
          disabled={props.disabled}
          onChange={(value) => props.onChange(lists ? typeOther(answers, field, value) : typeText(answers, field, value))}
        />
      )}
    </View>
  )
}

function Option(props: {
  label: string
  description?: string
  on: boolean
  multiple: boolean
  disabled: boolean
  onPress: () => void
}) {
  const { colors } = useTheme()
  const Icon = props.multiple ? (props.on ? SquareCheck : Square) : props.on ? CircleCheck : Circle
  return (
    <Pressable
      accessibilityRole={props.multiple ? 'checkbox' : 'radio'}
      accessibilityState={{ checked: props.on, disabled: props.disabled }}
      accessibilityLabel={props.description ? `${props.label}, ${props.description}` : props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      style={[styles.option, { borderColor: props.on ? colors.foreground : colors.border }]}
    >
      <Icon size={18} color={props.on ? colors.foreground : colors.mutedForeground} style={styles.optionIcon} />
      <View style={styles.flex}>
        <AppText variant="label">{props.label}</AppText>
        {props.description ? (
          <AppText variant="caption" tone="muted">
            {props.description}
          </AppText>
        ) : null}
      </View>
    </Pressable>
  )
}

function AnswerInput(props: {
  value: string
  label: string
  placeholder: string
  secret: boolean
  numeric: boolean
  disabled: boolean
  onChange: (value: string) => void
}) {
  const { colors } = useTheme()
  return (
    <TextInput
      value={props.value}
      onChangeText={props.onChange}
      editable={!props.disabled}
      accessibilityLabel={props.label}
      placeholder={props.placeholder}
      placeholderTextColor={colors.mutedForeground}
      secureTextEntry={props.secret}
      autoCapitalize={props.secret ? 'none' : 'sentences'}
      autoCorrect={!props.secret}
      keyboardType={props.numeric ? 'numbers-and-punctuation' : 'default'}
      multiline={!props.secret && !props.numeric}
      style={[type.body, styles.input, { color: colors.foreground, borderColor: colors.border, backgroundColor: colors.background }]}
    />
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  panel: { borderRadius: radius.lg, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  scroll: { flexGrow: 0, flexShrink: 1 },
  body: { padding: space.md + 2, gap: space.sm },
  title: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  footer: { paddingHorizontal: space.md + 2, paddingBottom: space.md + 2, gap: space.sm },
  pair: { flexDirection: 'row', gap: space.sm },
  field: { gap: space.sm, paddingTop: space.xs },
  option: { flexDirection: 'row', gap: space.sm + 2, borderWidth: 1, borderRadius: radius.md, padding: space.md },
  optionIcon: { marginTop: 1 },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: space.sm + 2, minHeight: 44 }
})
