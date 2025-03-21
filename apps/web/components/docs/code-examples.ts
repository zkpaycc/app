export const codeExamples = {
  initialization: {
    curl: `curl -X POST https://api.zkpay.cc/v1/channels \\
  -H "Content-Type: application/json" \\
  -d '{
    "chainId": 1,
    "targetAddress": "0x2b8E0c111c4D661b1A1F7614016f969df80Bc945",
    "amount": "100000000",
    "tokenAddress": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    "redirectUrl": "http://your-store.com/thank-you",
    "referenceId": "ORDER#123456",
    "metadata": {
      "customerEmail": "customer@example.com"
    }
  }'`,
    typescript: `import { zkpay } from '@zkpay/sdk';

// Initialize the SDK with your merchant address
const merchant = new zkpay.Merchant({
  merchantAddress: '0x2b8E0c111c4D661b1A1F7614016f969df80Bc945',
  confirmations: 2,
  redirectUrl: 'http://your-store.com/thank-you',
  webhookUrl: 'http://your-store.com/payment/webhook'
});

// Create a new payment channel
const channel = await merchant.createChannel({
  chainId: 1,
  amount: '100.00', // the SDK already wrap the value and calculate smallest unit amount internally for you
  currency: 'USDC',
  referenceId: 'ORDER#123456',
  metadata: {
    customerEmail: 'customer@example.com'
  }
});

console.log(\`Payment channel created: \${channel.id}\`);`,
  },
  checkStatus: {
    curl: `curl -X GET https://api.zkpay.cc/v1/channel/11145hV4uG2macsFfi4y5Yi98Zqo6inEmoX9ZiHnHg \\
  -H "Content-Type: application/json"`,
    typescript: `// Check payment status
const channel = await zkpay.getChannel('11145hV4uG2macsFfi4y5Yi98Zqo6inEmoX9ZiHnHg');

if (paymentStatus.status === 'completed') {
  console.log('Payment completed!');
  console.log(\`Transaction hash: \${paymentStatus.transactionHash}\`);
} else if (paymentStatus.status === 'pending') {
  console.log('Payment is pending confirmation...');
} else {
  console.log(\`Payment failed or expired: \${paymentStatus.status}\`);
}`,
  },
  webhook: {
    typescript: `// In your webhook handler (Express.js example):
app.post('/payment/webhook', express.json(), (req, res) => {
  const signature = req.headers['zkpay-signature'];
  
  // Verify webhook signature
  if (zkpay.verifyWebhookSignature(req.body, signature, 'whsec_your_webhook_secret')) {
    const event = req.body;
    
    if (event.type === 'completed') {
      // Handle successful payment
      const { id, transactionHash, amount } = event.data;
      console.log(\`Payment \${id} completed: \${amount}\`);
    }
    
    res.status(200).send('Webhook received');
  } else {
    res.status(400).send('Invalid signature');
  }
});`,
  },
};
