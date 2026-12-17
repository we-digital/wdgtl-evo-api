import assert from 'node:assert/strict';
import test from 'node:test';

import {
  INBOUND_UNSUPPORTED_TYPES,
  inboundTypeSkipped,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-inbound-queue';
import {
  MESSAGE_KINDS,
  messageKindMarks,
  messageKindText,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-message-kinds';

test('a poll shows its question and options, whatever the version and wrapper', () => {
  const poll = { name: 'When?', options: [{ optionName: 'Monday' }, { optionName: 'Friday' }] };
  for (const type of ['pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3'])
    assert.equal(messageKindText({ [type]: poll, messageContextInfo: {} }), '*Poll*\nWhen?\n- Monday\n- Friday');
  assert.equal(
    messageKindText({ ephemeralMessage: { message: { pollCreationMessageV3: poll } } }),
    '*Poll*\nWhen?\n- Monday\n- Friday',
  );
});

test('a company template shows its text and buttons in both stored shapes', () => {
  assert.equal(
    messageKindText({
      templateMessage: {
        hydratedTemplate: {
          hydratedTitleText: 'Order',
          hydratedContentText: 'Ready to collect',
          hydratedFooterText: 'Shop',
          hydratedButtons: [
            { quickReplyButton: { id: '1', displayText: 'Thanks' } },
            { urlButton: { displayText: 'Track', url: 'https://example.test/t' } },
          ],
        },
      },
    }),
    'Order\nReady to collect\nShop\n[Thanks]\n[Track] https://example.test/t',
  );
  const interactive = {
    header: { title: 'Sale' },
    body: { text: 'Today only' },
    footer: { text: 'Shop' },
    nativeFlowMessage: {
      buttons: [
        { name: 'cta_url', buttonParamsJson: '{"display_text":"Open","url":"https://example.test/s"}' },
        { name: 'broken', buttonParamsJson: '{' },
      ],
    },
    carouselMessage: { cards: [{ body: { text: 'Card one' } }, { body: { text: 'Card two' } }] },
  };
  const expected = 'Sale\nToday only\nShop\n[Open] https://example.test/s\nCard one\nCard two';
  assert.equal(messageKindText({ templateMessage: { interactiveMessageTemplate: interactive } }), expected);
  assert.equal(messageKindText({ interactiveMessage: interactive }), expected);
  assert.equal(messageKindText({ templateMessage: {} }), 'Company message without text');
  assert.equal(
    messageKindText({
      buttonsMessage: { contentText: 'Confirm?', footerText: 'Bank', buttons: [{ buttonText: { displayText: 'Yes' } }] },
    }),
    'Confirm?\nBank\n[Yes]',
  );
});

test('products and orders show the price WhatsApp multiplied by 1000', () => {
  assert.equal(
    messageKindText({
      productMessage: {
        product: {
          title: 'Tour',
          description: 'One day',
          priceAmount1000: { low: 1_500_000_000, high: 0, unsigned: false },
          currencyCode: 'IDR',
        },
      },
    }),
    '*Product*\nTour\n1,500,000 IDR\nOne day',
  );
  // Above 32 bits: 5,000,000 IDR.
  assert.equal(
    messageKindText({
      orderMessage: {
        orderTitle: 'Shop',
        itemCount: 2,
        totalAmount1000: { low: 705_032_704, high: 1, unsigned: false },
        totalCurrencyCode: 'IDR',
      },
    }),
    '*Order*\nShop\nItems: 2\n5,000,000 IDR',
  );
  assert.equal(messageKindText({ productMessage: { product: { title: 'Tour' } } }), '*Product*\nTour');
});

test('an invitation never shows its code, a sticker is named', () => {
  assert.equal(
    messageKindText({ groupInviteMessage: { groupName: 'Trip', caption: 'Join us', inviteCode: 'secretcode' } }),
    '*Invitation to a WhatsApp group*\nTrip\nJoin us',
  );
  assert.equal(messageKindText({ lottieStickerMessage: { message: { stickerMessage: {} } } }), 'Animated sticker');
});

test('ordinary messages and view-once media are left alone', () => {
  for (const message of [
    null,
    undefined,
    { conversation: 'hello' },
    { imageMessage: { caption: 'photo' } },
    { viewOnceMessageV2: { message: { imageMessage: {} } } },
    { placeholderMessage: { type: 0 } },
  ]) {
    assert.equal(messageKindText(message), undefined);
    assert.deepEqual(messageKindMarks(message), {});
  }
});

test('nothing automatic answers a kind; only company messages are quiet', () => {
  for (const kind of MESSAGE_KINDS)
    assert.deepEqual(
      messageKindMarks({ [kind]: {} }),
      ['templateMessage', 'buttonsMessage', 'interactiveMessage'].includes(kind)
        ? { no_auto_reply: true, quiet: true }
        : { no_auto_reply: true },
    );
});

test('live kinds are delivered, history still skips them', () => {
  for (const messageType of INBOUND_UNSUPPORTED_TYPES) {
    assert.equal(inboundTypeSkipped({ state: 'history_pending', payload: { messageType } }), true);
    assert.equal(
      inboundTypeSkipped({ state: 'pending', payload: { messageType } }),
      ['listMessage', 'eventMessage'].includes(messageType),
    );
  }
  assert.equal(inboundTypeSkipped({ state: 'pending', payload: { messageType: 'conversation' } }), false);
});
