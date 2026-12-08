import assert from 'node:assert/strict';
import { readConfig } from '../../../src/config.js';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { type CollaborationTest } from '../helpers/collaboration-fixture.js';
import { clickPanel, createManagedTopic, openPanel, replyText, sendDocument, sendDocumentAlbum, sendPhoto, waitForPanel } from '../helpers/telegram-actions.js';
import { completeWriteTask, taskInput, taskReadResult } from '../helpers/model-tasks.js';
import { it } from 'node:test';
import type { WorkflowTasks } from './workflow-tasks.js';

function waitForFolderRetirement(app: CollaborationTest, messageId: number, start: number): Promise<void> {
  return app.waitForCondition(() => app.apiCalls.slice(start).some(call => {
    if (call.method !== 'editMessageText') return false;
    const payload = call.payload as {message_id?: number; reply_markup?: {inline_keyboard?: unknown[][]}};
    return payload.message_id === messageId && payload.reply_markup?.inline_keyboard?.length === 0;
  }));
}

export function registerMediaSkillsAndFolders(getApp: () => CollaborationTest, tasks: Pick<WorkflowTasks, 'image' | 'explicitImage' | 'mention' | 'mentionImage' | 'replyPrompt' | 'replyMention' | 'replyImage' | 'replyDocument' | 'replyQuoted' | 'document' | 'documentOverwrite' | 'documentOnly' | 'documentAlbum' | 'documentMentionAlbum' | 'documentFinalAuthority' | 'settingsReply' | 'followup' | 'general'>): void {
  it('folder cancellation remains terminal while settings change', async () => {
    const app = getApp();
    app.setFolderOptions(['cancel-boundary']);
    const sessions = app.store.listSessions(app.telegram.bot.id);
    const start = app.apiCalls.length;
    await app.sendAndWait(tasks.general.prompt);
    const panel = await waitForPanel(app, 'folder', 'folder:', start);
    let acknowledged = false;
    app.bot.api.config.use(async (previous, method, payload, signal) => {
      const result = await previous(method,payload,signal);
      // Cancellation is terminal even when settings change during its acknowledgement.
      if (method === 'answerCallbackQuery' && !acknowledged) {
        acknowledged = true;
        app.setFolderOptions(['.', 'another-folder']);
      }
      return result;
    });
    const cancellationStart = app.apiCalls.length;
    await clickPanel(app, panel, panel.buttons.findIndex(data => data.endsWith(':cancel')));
    await waitForFolderRetirement(app,panel.messageId,cancellationStart);
    assert.equal(acknowledged,true);
    assert.deepEqual(app.store.listSessions(app.telegram.bot.id),sessions);
    assert.deepEqual(readConfig(app.config.configPath).instances.find(instance => instance.id === 1)!.chats[0]!.folder_options,['.', 'another-folder']);
    await assert.rejects(stat(join(app.omp.workspace,'cancel-boundary')),{code:'ENOENT'});
  });
  // Permanent: Live media must deliver actual bytes to the right prompt, with selected skills
  // and folder approval intact; text-only routing checks miss file loss or premature submission.
  it('media, skills, and folders', async t => {
    const app = getApp();
    const savedChat = () => readConfig(app.config.configPath).instances.find(instance => instance.id === 1)!.chats[0]!;
    const session = await createManagedTopic(app);
    const sessionsAfterForks = app.store.listSessions(app.telegram.bot.id).map(value => value.id);
    const imageBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
    const photoBase64 = (await readFile(new URL('../../../assets/telegram-topics.jpg', import.meta.url))).toString('base64');
    const documentName = 'e2e-image-attachment.png';
    const documentPath = join(session.cwd, documentName);
    const uploadStart = app.apiCalls.length;
    for (const [task, bytes] of [
      [tasks.document, Buffer.from(imageBase64, 'base64')],
      [tasks.documentOverwrite, Buffer.concat([Buffer.from(imageBase64, 'base64'), Buffer.from('replacement')])],
    ] as const) {
      const uploaded = await sendDocument(app, documentName, bytes, {
        threadId: session.threadId, caption: task.prompt, mimeType: 'image/png',
      });
      await completeWriteTask(app, task, uploaded, session.threadId);
      assert.deepEqual(await readFile(documentPath), bytes);
      const input = taskInput(app.omp.provider, task);
      assert.ok(input.text.includes(documentName));
      assert.ok(input.text.includes(documentPath));
      assert.deepEqual(input.images, []);
    }
    const fileOnlyBytes = Buffer.from('A captionless document is a prompt.');
    const fileOnly = await sendDocument(app, tasks.documentOnly.prompt, fileOnlyBytes, { threadId: session.threadId });
    await completeWriteTask(app, tasks.documentOnly, fileOnly, session.threadId);
    const fileOnlyPath = join(session.cwd, tasks.documentOnly.prompt);
    assert.deepEqual(await readFile(fileOnlyPath), fileOnlyBytes);
    assert.ok(taskInput(app.omp.provider, tasks.documentOnly).text.includes(fileOnlyPath));
    assert.deepEqual(taskInput(app.omp.provider, tasks.documentOnly).images, []);
    assert.ok(JSON.stringify(taskReadResult(app.omp.provider, tasks.documentOnly)).includes(fileOnlyBytes.toString('utf8')));
    t.diagnostic(`Upload delivery evidence: ${JSON.stringify(app.apiCalls.slice(uploadStart).filter(call => call.method === 'sendMessage').map(call => call.result))}`);
    for (const task of [tasks.image, tasks.explicitImage, tasks.mentionImage]) {
      const explicit = task === tasks.explicitImage;
      if (explicit) {
        const explicitSettings = await openPanel(app, '/settings', session.threadId);
        await clickPanel(app, explicitSettings, 0);
        await app.waitForCondition(() => savedChat().all_messages_are_prompts === false);
        await sendPhoto(app, session.threadId, 'Ignored image discussion', photoBase64);
      }
      const caption = task === tasks.mentionImage ? `@${app.telegram.bot.username.toUpperCase()} ${task.prompt}`
        : explicit ? `/p@${app.telegram.bot.username} ${task.prompt}` : task.prompt;
      const uploaded = await sendPhoto(app, session.threadId, caption, photoBase64);
      await completeWriteTask(app, task, uploaded, session.threadId);
      const input = taskInput(app.omp.provider, task);
      assert.equal(input.images.length, 1);
      assert.match(input.images[0]!, /^data:image\/[^;]+;base64,/);
      assert.ok(!input.text.includes('/skill:e2e-review'));
      if (task === tasks.mentionImage) {
        assert.ok(input.text.endsWith(task.prompt));
        assert.ok(!input.text.toLowerCase().includes(`@${app.telegram.bot.username.toLowerCase()}`));
      }
    }
    // JsonMessage embeds the same-chat reply with its text/media, but not nested replies:
    // https://github.com/tdlib/telegram-bot-api/blob/master/telegram-bot-api/Client.cpp (JsonMessage::store).
    for (const [task, trigger] of [
      [tasks.replyPrompt, `/p@${app.telegram.bot.username}`],
      [tasks.replyMention, `@${app.telegram.bot.username.toUpperCase()}`],
    ] as const) {
      const selected = await app.sendAndWait(task.prompt, session.threadId);
      const submitted = await replyText(app, selected.id, session.threadId, trigger);
      await completeWriteTask(app, task, submitted, session.threadId);
      const input = taskInput(app.omp.provider, task);
      assert.ok(input.text.endsWith(task.prompt));
      assert.ok(!input.text.includes(`> ${task.prompt}`));
      assert.deepEqual(input.images, []);
    }
    const selectedImage = await sendPhoto(app, session.threadId, tasks.replyImage.prompt, photoBase64);
    await app.waitForMessageHandled(selectedImage.id);
    const imageReply = await replyText(app, selectedImage.id, session.threadId, '/p');
    await completeWriteTask(app, tasks.replyImage, imageReply, session.threadId);
    const replyImageInput = taskInput(app.omp.provider, tasks.replyImage);
    assert.ok(replyImageInput.text.endsWith(tasks.replyImage.prompt));
    assert.ok(!replyImageInput.text.includes(`> ${tasks.replyImage.prompt}`));
    assert.equal(replyImageInput.images.length, 1);
    assert.match(replyImageInput.images[0]!, /^data:image\/[^;]+;base64,/);
    const replyDocumentName = 'selected-reply-document.txt';
    const replyDocumentBytes = Buffer.from('Only the selected replied document is attached.');
    const selectedDocument = await sendDocument(app, replyDocumentName, replyDocumentBytes, {
      threadId: session.threadId, caption: tasks.replyDocument.prompt,
    });
    await app.waitForMessageHandled(selectedDocument.id);
    const replyDocumentPath = join(session.cwd, replyDocumentName);
    assert.equal(existsSync(replyDocumentPath), false);
    const documentReply = await replyText(app, selectedDocument.id, session.threadId, `@${app.telegram.bot.username}`);
    await completeWriteTask(app, tasks.replyDocument, documentReply, session.threadId);
    assert.deepEqual(await readFile(replyDocumentPath), replyDocumentBytes);
    const replyDocumentInput = taskInput(app.omp.provider, tasks.replyDocument);
    assert.ok(replyDocumentInput.text.includes(replyDocumentPath));
    assert.ok(replyDocumentInput.text.includes(tasks.replyDocument.prompt));
    assert.ok(!replyDocumentInput.text.includes(`> ${tasks.replyDocument.prompt}`));
    assert.deepEqual(replyDocumentInput.images, []);
    const quotedSource = await app.sendAndWait('Explicit prompt reply context', session.threadId);
    const quotedReply = await replyText(app, quotedSource.id, session.threadId, `/p ${tasks.replyQuoted.prompt}`);
    await completeWriteTask(app, tasks.replyQuoted, quotedReply, session.threadId);
    assert.ok(taskInput(app.omp.provider, tasks.replyQuoted).text.endsWith(`> Explicit prompt reply context\n\n${tasks.replyQuoted.prompt}`));
    const requestsBeforeDiscussion = app.omp.provider.requests.size;
    await app.sendAndWait('@OtherUnrelatedBot ignored discussion', session.threadId);
    await app.sendAndWait(`${app.telegram.bot.username} ignored plain username`, session.threadId);
    const source = await app.sendAndWait('Mentioned reply context', session.threadId);
    assert.equal(app.omp.provider.requests.size, requestsBeforeDiscussion);
    const mentioned = await replyText(app, source.id, session.threadId, `@${app.telegram.bot.username.toUpperCase()} ${tasks.mention.prompt}`);
    await completeWriteTask(app, tasks.mention, mentioned, session.threadId);
    const mentionInput = taskInput(app.omp.provider, tasks.mention).text;
    assert.ok(mentionInput.endsWith(`> Mentioned reply context\n\n${tasks.mention.prompt}`));
    assert.ok(!mentionInput.toLowerCase().includes(`@${app.telegram.bot.username.toLowerCase()}`));
    const promptSettings = await openPanel(app, '/settings', session.threadId);
    await replyText(app, promptSettings.messageId, session.threadId, '/unknown Not a setting or task');
    const settingsTask = await replyText(app, promptSettings.messageId, session.threadId, `/p ${tasks.settingsReply.prompt}`);
    await completeWriteTask(app, tasks.settingsReply, settingsTask, session.threadId);
    await clickPanel(app, promptSettings, 0);
    await app.waitForCondition(() => savedChat().all_messages_are_prompts === true);
  
    await app.waitForCondition(() => app.store.getSkillCatalog(session.instanceId)?.some(skill => skill.name === 'e2e-review') ?? false);
    await app.sendAndWait('/unrecognized command', session.threadId);
    const skillKey = { botId: app.telegram.bot.id, destination: { kind: 'topic' as const, chatId: session.chatId, threadId: session.threadId }, userId: app.telegram.user.account.id };
    const skillPicker = await openPanel(app, '/skills', session.threadId);
    await clickPanel(app, skillPicker, 0);
    await clickPanel(app, skillPicker, 0);
    const skillCommand = await app.sendAndWait('/skill_e2e_review', session.threadId);
    assert.deepEqual(app.store.getPendingSkills(skillKey), ['e2e-review']);
    await app.sendAndWait('/skills clear', session.threadId);
    assert.deepEqual(app.store.getPendingSkills(skillKey), []);
    await replyText(app, skillCommand.id, session.threadId, '/p');
    assert.deepEqual(app.store.getPendingSkills(skillKey), ['e2e-review']);
    const generalPicker = await openPanel(app, '/skills');
    await clickPanel(app, generalPicker, 0);
    const generalSkillKey = { ...skillKey, destination: { kind: 'general' as const, chatId: session.chatId } };
    await app.waitForCondition(() => app.store.getPendingSkills(generalSkillKey).includes('e2e-review'));
    await app.sendAndWait('/skills clear');
    assert.deepEqual(app.store.getPendingSkills(generalSkillKey), []);
    assert.deepEqual(app.store.getPendingSkills(skillKey), ['e2e-review']);
    const followup = await app.sendAndWait(tasks.followup.prompt, session.threadId);
    await completeWriteTask(app, tasks.followup, followup, session.threadId);
    assert.deepEqual(app.store.listSessions(app.telegram.bot.id).map(value => value.id), sessionsAfterForks);
    assert.deepEqual(app.store.getPendingSkills(skillKey), []);
    assert.ok(taskInput(app.omp.provider, tasks.followup).text.includes(`/skill:e2e-review\n\n${tasks.followup.prompt}`));
  
    const selectedDirectory = join(app.omp.workspace, 'selected', 'nested');
    const assertRetiredEntryConsumed = async (messageId: number) => {
      const config = readConfig(app.config.configPath);
      const sessions = app.store.listSessions(app.telegram.bot.id);
      const requests = structuredClone([...app.omp.provider.requests]);
      const frames = structuredClone(app.guestFrames.filter(frame => frame.t === 'prompt'));
      const skills = app.store.getPendingSkills(generalSkillKey);
      for (const text of ['retired-folder-must-not-be-added', '/p Retired folder entry must not submit a task', '/skills clear']) {
        await replyText(app, messageId, 1, text);
        assert.deepEqual(readConfig(app.config.configPath), config);
        assert.deepEqual(app.store.listSessions(app.telegram.bot.id), sessions);
        assert.deepEqual([...app.omp.provider.requests], requests);
        assert.deepEqual(app.guestFrames.filter(frame => frame.t === 'prompt'), frames);
        assert.deepEqual(app.store.getPendingSkills(generalSkillKey), skills);
      }
    };
    app.setFolderOptions(['selected/nested']);
    await app.sendAndWait('/skill_e2e_review');
    const folderStart = app.apiCalls.length;
    await app.sendAndWait(tasks.general.prompt);
    const folders = await waitForPanel(app, 'folder', 'folder:', folderStart);
    assert.deepEqual(app.store.listSessions(app.telegram.bot.id).map(current => current.id), sessionsAfterForks);
    assert.deepEqual(app.store.getPendingSkills(generalSkillKey), ['e2e-review']);
    await assert.rejects(stat(selectedDirectory), { code: 'ENOENT' });
    const soleCancellationStart = app.apiCalls.length;
    await clickPanel(app, folders, folders.buttons.findIndex(data => data.endsWith(':cancel')));
    app.setFolderOptions(['.', 'another-folder']);
    await waitForFolderRetirement(app,folders.messageId,soleCancellationStart);
    const cancelledChoiceStart = app.apiCalls.length;
    await app.sendAndWait(tasks.general.prompt);
    const cancelledChoices = await waitForPanel(app, 'folder', 'folder:', cancelledChoiceStart);
    await app.restart();
    const cancelledEntryStart = app.apiCalls.length;
    await clickPanel(app, cancelledChoices, cancelledChoices.buttons.findIndex(data => data.endsWith(':add')));
    const cancelledEntry = await waitForPanel(app, 'folder', 'folder:', cancelledEntryStart);
    await app.restart();
    const cancellationStart = app.apiCalls.length;
    await clickPanel(app, cancelledEntry, cancelledEntry.buttons.findIndex(data => data.endsWith(':cancel')));
    await waitForFolderRetirement(app,cancelledEntry.messageId,cancellationStart);
    await app.restart();
    await assertRetiredEntryConsumed(cancelledEntry.messageId);
    await assert.rejects(stat(selectedDirectory), { code: 'ENOENT' });
    assert.deepEqual(app.store.listSessions(app.telegram.bot.id).map(current => current.id), sessionsAfterForks);
    assert.deepEqual(app.store.getPendingSkills(generalSkillKey), ['e2e-review']);
    app.setFolderOptions(['.', 'another-folder']);
    const confirmationStart = app.apiCalls.length;
    const initialDocumentName = 'initial-folder-document.txt';
    const initialDocumentBytes = Buffer.from('Save only after the destination folder is selected.');
    const initialDocumentPath = join(selectedDirectory, initialDocumentName);
    const general = await sendDocument(app, initialDocumentName, initialDocumentBytes, { caption: tasks.general.prompt });
    const choices = await waitForPanel(app, 'folder', 'folder:', confirmationStart);
    await app.restart();
    const entryStart = app.apiCalls.length;
    await clickPanel(app, choices, choices.buttons.findIndex(data => data.endsWith(':add')));
    const entry = await waitForPanel(app, 'folder', 'folder:', entryStart);
    assert.notEqual(entry.messageId, choices.messageId);
    const [entryMessage] = await app.telegram.user.client.getMessages(app.telegram.forum.chat, [entry.messageId]);
    if (entryMessage?.raw._ !== 'message' || entryMessage.raw.replyMarkup?._ !== 'replyInlineMarkup')
      throw new Error('Missing Telegram folder-entry markup');
    assert.equal(entryMessage.raw.replyMarkup.forceReply, true);
    assert.deepEqual(savedChat().folder_options, ['.', 'another-folder']);
    assert.deepEqual(app.store.listSessions(app.telegram.bot.id).map(current => current.id), sessionsAfterForks);
    assert.deepEqual(app.store.getPendingSkills(generalSkillKey), ['e2e-review']);
    await assert.rejects(stat(selectedDirectory), { code: 'ENOENT' });
    await app.restart();
    const creationStart = app.apiCalls.length;
    await replyText(app, entry.messageId, 1, 'selected/nested');
    const confirmation = await waitForPanel(app, 'folder', 'folder:', creationStart);
    assert.deepEqual(savedChat().folder_options, ['.', 'another-folder', 'selected/nested']);
    assert.deepEqual(app.store.listSessions(app.telegram.bot.id).map(current => current.id), sessionsAfterForks);
    assert.deepEqual(app.store.getPendingSkills(generalSkillKey), ['e2e-review']);
    await assert.rejects(stat(selectedDirectory), { code: 'ENOENT' });
    await assert.rejects(readFile(initialDocumentPath), { code: 'ENOENT' });
    await assert.rejects(readFile(join(app.omp.workspace, initialDocumentName)), { code: 'ENOENT' });
    await app.restart();
    assert.deepEqual(savedChat().folder_options, ['.', 'another-folder', 'selected/nested']);
    await assertRetiredEntryConsumed(entry.messageId);
    await clickPanel(app, confirmation, confirmation.buttons.findIndex(data => data.endsWith(':create')));
    const generalReply = await completeWriteTask(app, tasks.general, general);
    const allSessions = app.store.listSessions(app.telegram.bot.id);
    const created = allSessions.find(value => !sessionsAfterForks.includes(value.id))!;
    assert.deepEqual(allSessions.map(value => value.id).filter(id => id !== created.id), sessionsAfterForks);
    assert.deepEqual(created.runtime, { kind: 'managed' });
    assert.equal(created.instanceId, 1);
    assert.equal(created.cwd, selectedDirectory);
    assert.equal((await stat(selectedDirectory)).isDirectory(), true);
    assert.deepEqual(savedChat().folder_options, ['.', 'another-folder', 'selected/nested']);
    assert.deepEqual(JSON.parse(await readFile(join(selectedDirectory, tasks.general.path), 'utf8')), tasks.general.evidence);
    assert.deepEqual(await readFile(initialDocumentPath), initialDocumentBytes);
    assert.ok(taskInput(app.omp.provider, tasks.general).text.includes(initialDocumentPath));
    assert.deepEqual(taskInput(app.omp.provider, tasks.general).images, []);
    await assert.rejects(readFile(join(app.omp.workspace, tasks.general.path), 'utf8'), { code: 'ENOENT' });
    app.setFolderOptions([]);
    assert.notEqual(created.threadId, session.threadId);
    assert.notEqual(created.threadId, 1);
    assert.equal(generalReply.replyToMessage?.threadId, created.threadId);
    assert.equal(app.store.getTopic({ botId: app.telegram.bot.id, destination: { kind: 'general', chatId: session.chatId } }), undefined);
    assert.equal(app.store.promptQueue.has(created.id), false);
    assert.deepEqual(app.store.getPendingSkills(generalSkillKey), []);
    assert.ok(taskInput(app.omp.provider, tasks.general).text.includes(`/skill:e2e-review\n\n${tasks.general.prompt}`));
    await app.restart();
    await assertRetiredEntryConsumed(entry.messageId);
    app.omp.provider.assertComplete([tasks.image.name, tasks.explicitImage.name, tasks.mention.name, tasks.mentionImage.name, tasks.document.name, tasks.documentOverwrite.name, tasks.documentOnly.name, tasks.settingsReply.name, tasks.followup.name, tasks.general.name]);
    app.omp.provider.assertComplete([tasks.replyPrompt.name, tasks.replyMention.name, tasks.replyImage.name, tasks.replyDocument.name, tasks.replyQuoted.name]);
  });
  // Permanent: Losing final authority after a successful file write must suppress the prompt
  // without undoing the bytes; cancellation-before-write cases cover a different checkpoint.
  it('existing-session upload rechecks authority before submitting its prompt', async () => {
    const app = getApp();
    const session = await createManagedTopic(app);
    const filename = 'final-authority-document.txt';
    const path = join(session.cwd, filename);
    const bytes = Buffer.from('The upload can finish without authorizing the later prompt.');
    const diagnostic = new Error('E2E lost final prompt authorization lookup response');
    let acknowledged = false;
    let interrupted = false;
    let intercept = true;
    app.bot.api.config.use(async (previous, method, payload, signal) => {
      const result = await previous(method, payload, signal);
      if (intercept) {
        if (method === 'sendMessage' && existsSync(path)) acknowledged = true;
        if (method === 'getChatMember' && acknowledged && !interrupted) {
          // Drop a real authorization response only after the real file and acknowledgement exist.
          interrupted = true;
          app.omp.log('document.prompt.authorization.lost-response', {sessionId:session.id, result, diagnostic});
          throw diagnostic;
        }
      }
      return result;
    });
    try {
      const sent = await sendDocument(app, filename, bytes, {
        threadId:session.threadId, caption:tasks.documentFinalAuthority.prompt,
      });
      await app.waitForMessageHandled(sent.id);
      assert.equal(interrupted, true);
      assert.deepEqual(await readFile(path), bytes);
      assert.deepEqual(app.omp.provider.requests.get(tasks.documentFinalAuthority.name), []);
    } finally {
      intercept = false;
    }
  });
  // Permanent: Telegram album aggregation must submit every file once with shared reply anchors;
  // single-upload cases cannot expose split prompts or mismatched album acknowledgements.
  it('document albums submit all files in one explicit prompt', async () => {
    const app = getApp();
    const session = await createManagedTopic(app);
    const settings = await openPanel(app, '/settings', session.threadId);
    await clickPanel(app, settings, 0);
    await app.waitForCondition(() => readConfig(app.config.configPath).instances[0]!.chats[0]!.all_messages_are_prompts === false);
    const files = [
      {name:'album-first.txt', bytes:Buffer.from('First album attachment')},
      {name:'album-second.txt', bytes:Buffer.from('Second album attachment')},
    ];
    for (const [task, captions] of [
      [tasks.documentAlbum, `/p ${tasks.documentAlbum.prompt}`],
      [tasks.documentMentionAlbum, ['Album first caption 😀', `😀 @${app.telegram.bot.username.toUpperCase()} ${tasks.documentMentionAlbum.prompt} @${app.telegram.bot.username}`]],
    ] as const) {
      const sent = await sendDocumentAlbum(app, session.threadId, captions, files);
      await completeWriteTask(app, task, sent[0]!, session.threadId);
      const input = taskInput(app.omp.provider, task);
      if (task === tasks.documentMentionAlbum) {
        assert.ok(input.text.includes(`Album first caption 😀\n\n😀  ${task.prompt}`));
        assert.ok(!input.text.toLowerCase().includes(`@${app.telegram.bot.username.toLowerCase()}`));
      }
      for (const file of files) {
        const path = join(session.cwd, file.name);
        assert.deepEqual(await readFile(path), file.bytes);
        assert.ok(input.text.includes(path));
      }
      assert.deepEqual(input.images, []);
      const binding = await app.runtime.existingBinding(session);
      assert.ok(binding);
      const first = app.store.getMessageAnchor(session.id, binding.sessionId, session.chatId, sent[0]!.id);
      const second = app.store.getMessageAnchor(session.id, binding.sessionId, session.chatId, sent[1]!.id);
      assert.ok(first);
      assert.deepEqual(second, first);
    }
    app.omp.provider.assertComplete([tasks.documentAlbum.name, tasks.documentMentionAlbum.name]);
  });
}
