export const codeExamples = {
  initialization: {
    curl: `curl -X POST https://api.zkpay.cc/v1/public/channels \\
  -H "Content-Type: application/json" \\
  -d '{
    "chainId": 11155111,
    "targetAddress": "0xYourMerchantAddress",
    "amount": "100000000000000",
    "metadata": {
      "referenceId": "ORDER#1233456"
    }
  }'`,
    typescript: `import { Merchant, chains } from "@zkpay/sdk";

const merchant = new Merchant({
  merchantAddress: "0xYourMerchantAddress",
  redirectUrl: "https://yourdomain.com/webhook",
  webhookUrl: "https://yourdomain.com/order/ZKPAY-ID-PLACEHOLDER/success",
});

const payment = await merchant.createPayment({
  chain: chains.sepolia,
  currency: "ETH",
  amount: "0.0001",
  metadata: {
    referenceId: "ORDER#1233456",
  },
});

console.log("Payment channel URL:", payment.url);`,
  },
  checkStatus: {
    curl: `curl -X GET https://api.zkpay.cc/v1/public/channels/6oyWE4vmosa6kmdP2aGvcnckH8KKQbqatxf5enrhfF8tY1Y \\
  -H "Content-Type: application/json"`,
    typescript: `
const channel = await merchant.getPayment('6oyWE4vmosa6kmdP2aGvcnckH8KKQbqatxf5enrhfF8tY1Y');

if (channel.status === 'received') {
  console.log('Payment fully received!');
  console.log(\`Transaction hash: \${channel.transactionHash}\`);
} else if (channel.status === 'partial') {
  console.log('Payment partially received...');
} else {
  console.log('Payment still active, awaiting funds...');
}`,
  },
  webhook: {
    typescript: `import { verifySignature } from '@zkpay/sdk';
import express from 'express';

const app = express();
app.use(express.json());

app.post('/payment/webhook', async (req, res) => {
  const signature = req.headers['x-signature'];
  const payload = req.body;

  // Verify webhook signature
  const isValid = await verifySignature(payload, signature);
  if (!isValid) {
    return res.status(400).send('Invalid signature');
  }

  const event = payload;
  if (event.type === 'received') {
    console.log(\`Payment \${event.data.id} fully received: \${event.data.amount}\`);
  } else if (event.type === 'partial') {
    console.log(\`Partial payment for \${event.data.id}: \${event.data.amount}\`);
  }

  res.status(200).send('Webhook received');
});

app.listen(3000, () => console.log('Webhook server running on port 3000'));`,
    manual: `from eth_account import Account
import requests
from flask import Flask, request, Response

app = Flask(__name__)

@app.route('/webhook', methods=['POST'])
def verify_webhook():
    signature = request.headers.get('x-signature')
    payload = request.get_json()

    # Step 1: Fetch operator address
    response = requests.get('https://api.zkpay.cc/')
    operator = response.json()['operator']  # e.g., "0xd10A6AE6eBa017FAb5b29fA7f895a61Da64A8f00"

    # Step 2: Verify signature
    message = f"\\x19Ethereum Signed Message:\\n{len(str(payload))}{str(payload)}"
    recovered_address = Account.recover_message(message, signature=signature)

    if recovered_address.lower() == operator.lower():
        print("Signature verified!")
        event = payload
        if event['type'] == 'received':
            print(f"Payment {event['data']['id']} fully received: {event['data']['amount']}")
        elif event['type'] == 'partial':
            print(f"Partial payment for {event['data']['id']}: {event['data']['amount']}")
        return Response("Webhook received", status=200)
    else:
        print("Invalid signature")
        return Response("Invalid signature", status=400)

if __name__ == '__main__':
    app.run(port=3000, debug=True)`,
  },
};
