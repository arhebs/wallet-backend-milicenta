FROM node:alpine

COPY . .

CMD ["npm", "run", "start:prod"]
